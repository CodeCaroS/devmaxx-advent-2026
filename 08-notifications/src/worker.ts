import { CAP_WINDOW_MS, decide, retryDelay, type Job } from './policy.ts';
import type { Provider } from './provider-client.ts';
import type { Queue } from './queue.ts';

export interface WorkerConfig {
  concurrency: number;
  leaseMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Marketing jobs claimed per round even when urgent ones fill every slot. Without it a long urgent backlog starves marketing. */
  marketingFloor: number;
  /** Tokens of the global rate limit that marketing may not touch, so a campaign cannot use up the budget of an urgent message. */
  urgentReserve: number;
}

export interface WorkerDeps {
  queue: Queue;
  provider: Provider;
  now: () => number;
  random: () => number;
  config: WorkerConfig;
  log?: (message: string) => void;
}

export function createWorker({ queue, provider, now, random, config, log = console.log }: WorkerDeps) {
  let busy = 0;
  const running = new Set<Promise<void>>();

  // Marketing's share of rounds in which the rate limit left fewer tokens than slots, saved up until it is worth a send.
  let owed = 0;

  async function claimRound(): Promise<Job[]> {
    const free = config.concurrency - busy;
    if (free <= 0) return [];
    const t = now();
    // Urgent first, with no tokens held back. Unused tokens go back.
    const granted = await queue.takeTokens(free, 0, t);
    const scarce = granted < free;
    const share = scarce ? Math.min(Math.floor(owed), granted) : 0;
    const forUrgent = granted - share;
    const urgent = forUrgent > 0 ? await queue.claim('urgent', forUrgent, t, config.leaseMs) : [];
    const claimed = [...urgent];
    try {
      if (forUrgent > urgent.length) await queue.giveTokens(forUrgent - urgent.length);
      else if (scarce) owed += (urgent.length * config.marketingFloor) / config.concurrency;
      if (share > 0) {
        const marketing = await queue.claim('marketing', share, t, config.leaseMs);
        claimed.push(...marketing);
        owed = marketing.length < share ? 0 : owed - share; // nothing waiting: nothing is owed either
        if (marketing.length < share) await queue.giveTokens(share - marketing.length);
      }
      // Urgent filled every slot: marketing still gets its floor, and may use the reserve for it.
      const backlog = urgent.length >= free;
      const wantMarketing = backlog ? config.marketingFloor : free - claimed.length;
      const grantedMarketing = wantMarketing > 0 ? await queue.takeTokens(wantMarketing, backlog ? 0 : config.urgentReserve, t) : 0;
      if (grantedMarketing > 0) {
        const marketing = await queue.claim('marketing', grantedMarketing, t, config.leaseMs);
        claimed.push(...marketing);
        if (grantedMarketing > marketing.length) await queue.giveTokens(grantedMarketing - marketing.length);
      }
    } catch (error) {
      // What is claimed gets sent. Dropping it would leave an urgent message lying around until its lease runs out.
      if (claimed.length === 0) throw error;
      log(`Claiming marketing failed: ${(error as Error).message}`);
    }
    return claimed;
  }

  async function processJob(job: Job, user: Parameters<typeof decide>[1], recent: number[]) {
    const t = now();
    const settle = async (ok: Promise<boolean>) => {
      // false: the lease ran out and another worker owns the job now. Its result counts, ours does not.
      if (!(await ok)) log(`Lost the claim on ${job.id}, result discarded`);
    };
    if (job.attempts > config.maxAttempts) return settle(queue.finish(job, { state: 'dead', reason: 'max_attempts' }, t));

    const decision = decide(job, user, recent, t);
    if (decision.action === 'drop') return settle(queue.finish(job, { state: 'dropped', reason: decision.reason }, t));
    if (decision.action === 'defer') return settle(queue.reschedule(job, decision.until, job.attempts - 1, decision.reason));
    // Jobs of one batch run side by side and share this list: count the send now, not after the provider answered.
    if (job.priority === 'marketing') recent.push(t);

    // No transaction is open here, only the lease protects the job during the call.
    const result = await provider.send(job, user!.deviceToken!, t);
    const after = now();
    switch (result.kind) {
      case 'sent':
        return settle(queue.finish(job, { state: 'sent' }, after));
      case 'invalid_token':
        await queue.disableToken(job.userId, user!.deviceToken!, after);
        return settle(queue.finish(job, { state: 'dropped', reason: 'invalid_token' }, after));
      case 'permanent':
        return settle(queue.finish(job, { state: 'dead', reason: 'permanent_error' }, after, result.error));
      case 'retry': {
        if (job.attempts >= config.maxAttempts) return settle(queue.finish(job, { state: 'dead', reason: 'max_attempts' }, after, result.error));
        const delay = retryDelay(job.attempts, config.backoffBaseMs, config.backoffCapMs, random, result.retryAfterMs);
        return settle(queue.reschedule(job, after + delay, job.attempts, result.error));
      }
    }
  }

  async function processBatch(jobs: Job[]) {
    try {
      const ids = [...new Set(jobs.map((j) => j.userId))];
      // Settings are read now, after the claim: whatever the user changed since the enqueue counts.
      const [users, recent] = await Promise.all([queue.users(ids), queue.recentMarketing(ids, now() - CAP_WINDOW_MS)]);
      for (const id of ids) if (!recent.has(id)) recent.set(id, []);
      await Promise.all(
        jobs.map((job) =>
          processJob(job, users.get(job.userId), recent.get(job.userId)!)
            .catch((error) => log(`Job ${job.id} failed, its lease will run out: ${error.message}`))
            .finally(() => busy--),
        ),
      );
    } catch (error) {
      busy -= jobs.length; // users could not be read; the leases run out and the jobs come back
      log(`Batch failed: ${(error as Error).message}`);
    }
  }

  return {
    /** Claims what fits into the free slots and starts it. Does not wait for the provider. */
    async tick(): Promise<number> {
      const jobs = await claimRound();
      if (jobs.length === 0) return 0;
      busy += jobs.length;
      const p: Promise<void> = processBatch(jobs).finally(() => running.delete(p));
      running.add(p);
      return jobs.length;
    },
    /** Waits for every started job: used on shutdown and in tests. */
    async idle() {
      while (running.size > 0) await Promise.all(running);
    },
    get busy() {
      return busy;
    },
  };
}
