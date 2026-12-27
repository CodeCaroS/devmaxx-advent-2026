import type { Job, Queue } from './queue.ts';

export interface Context {
  /** The same for every attempt of one job. Pass it on wherever a second execution would hurt. */
  idempotencyKey: string;
  attempt: number;
  /** Fires when the lease is lost: another worker has the job now, so stop. */
  signal: AbortSignal;
}
export type Handler = (payload: Record<string, unknown>, context: Context) => Promise<void>;

/** 1 s, 2 s, 4 s ... up to an hour, spread by half so that failures of one moment do not come back in one moment. */
export const backoffMs = (attempt: number, random = Math.random) => Math.min(3_600_000, 1000 * 2 ** (attempt - 1)) * (0.5 + random() / 2);

export function createWorker(queue: Pick<Queue, 'claim' | 'heartbeat' | 'done' | 'failed'>, handlers: Record<string, Handler>, o: { name: string; concurrency: number; leaseMs: number }) {
  const running = new Map<string, { job: Job; abort: AbortController; end: Promise<void>; expiry: NodeJS.Timeout }>();
  let onFree = () => {};

  // Without an answer from the database nobody else says that the lease is over. asked is the moment before the
  // question, so this fires before anybody else can have the job.
  const expire = (abort: AbortController, asked: number) =>
    setTimeout(() => abort.abort(new Error('Lease ran out')), asked + o.leaseMs - performance.now());

  async function run(job: Job, abort: AbortController) {
    try {
      const handler = handlers[job.handler];
      if (!handler) throw new Error(`Unknown handler ${job.handler}`);
      await handler(job.payload, { idempotencyKey: `job-${job.id}`, attempt: job.attempt, signal: abort.signal });
      if (!abort.signal.aborted) await queue.done(job);
    } catch (error) {
      if (!abort.signal.aborted) await queue.failed(job, (error as Error).message, backoffMs(job.attempt));
    }
  }

  return {
    running: () => running.size,
    /** Called when a place becomes free, so that nobody waits for the next poll. */
    whenFree: (kick: () => void) => (onFree = kick),
    /** Takes only as many jobs as there are free places: the rest stays visible for other workers. */
    async claim() {
      const free = o.concurrency - running.size;
      if (free <= 0) return false;
      const asked = performance.now();
      const jobs = await queue.claim(o.name, free, o.leaseMs);
      for (const job of jobs) {
        const abort = new AbortController();
        // If even noting the result fails (database away), the lease runs out and the job is done again.
        const end = run(job, abort).catch((error) => console.error(`Job ${job.id}:`, error.message)).finally(() => {
          clearTimeout(entry.expiry);
          // After a lost lease this worker may already have the same job again.
          if (running.get(job.id) === entry) running.delete(job.id);
          onFree();
        });
        const entry = { job, abort, end, expiry: expire(abort, asked) };
        running.set(job.id, entry);
      }
      return jobs.length === free && running.size < o.concurrency;
    },
    /** Every third of a lease. */
    async heartbeat() {
      const mine = [...running.values()];
      if (!mine.length) return;
      const asked = performance.now();
      const kept = await queue.heartbeat(mine.map((r) => r.job), o.leaseMs);
      for (const r of mine) {
        if (running.get(r.job.id) !== r) continue;
        clearTimeout(r.expiry);
        if (kept.has(r.job.id)) r.expiry = expire(r.abort, asked);
        else r.abort.abort(new Error('Lease lost'));
      }
    },
    idle: async () => void (await Promise.all([...running.values()].map((r) => r.end))),
  };
}
