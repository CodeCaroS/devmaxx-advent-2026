import type { Job, Priority, User } from '../src/policy.ts';
import type { Provider, SendResult } from '../src/provider-client.ts';
import type { Outcome, Queue } from '../src/queue.ts';

export interface Row extends Job {
  state: 'pending' | 'sent' | 'dropped' | 'dead';
  reason?: string;
  runAt: number;
  leaseUntil: number | null;
  sentAt?: number;
  lastError?: string;
}

/** In-memory queue with the same rules as the SQL: priority, run_at, lease, fence by attempts, token bucket. */
export function fakeQueue(opts: { tokens?: number } = {}) {
  const rows = new Map<string, Row>();
  const users = new Map<string, User>();
  const disabled: string[] = [];
  const state = { tokens: opts.tokens ?? Infinity, taken: 0 };
  let seq = 0;
  const add = (priority: Priority, over: Partial<Row> = {}, now = 0): Row => {
    const row: Row = { id: `n${++seq}`, userId: 'u1', category: 'promo', priority, title: 't', body: 'b', expiresAt: now + 3600_000, attempts: 0, state: 'pending', runAt: now, leaseUntil: null, ...over };
    rows.set(row.id, row);
    return row;
  };
  const queue: Queue = {
    async takeTokens(n, keep) {
      const g = Math.max(0, Math.min(n, Math.floor(state.tokens - keep)));
      state.tokens -= g;
      state.taken += g;
      return g;
    },
    async giveTokens(n) {
      state.tokens += n;
    },
    async claim(priority, n, now, leaseMs) {
      const due = [...rows.values()]
        .filter((r) => r.state === 'pending' && r.priority === priority && r.runAt <= now && (r.leaseUntil === null || r.leaseUntil <= now))
        .sort((a, b) => a.runAt - b.runAt)
        .slice(0, n);
      for (const r of due) (r.attempts++, (r.leaseUntil = now + leaseMs));
      return due.map((r) => ({ ...r }));
    },
    async users(ids) {
      return new Map(ids.filter((i) => users.has(i)).map((i) => [i, { ...users.get(i)! }]));
    },
    async recentMarketing(ids, since) {
      const out = new Map<string, number[]>();
      for (const r of rows.values()) {
        if (r.state === 'sent' && r.priority === 'marketing' && ids.includes(r.userId) && r.sentAt! > since) out.set(r.userId, [...(out.get(r.userId) ?? []), r.sentAt!]);
      }
      return out;
    },
    async finish(job, outcome: Outcome, now, error) {
      const r = rows.get(job.id)!;
      if (r.attempts !== job.attempts || r.state !== 'pending') return false;
      Object.assign(r, { state: outcome.state, leaseUntil: null, lastError: error ?? r.lastError });
      if ('reason' in outcome) r.reason = outcome.reason;
      if (outcome.state === 'sent') r.sentAt = now;
      return true;
    },
    async reschedule(job, runAt, attempts, error) {
      const r = rows.get(job.id)!;
      if (r.attempts !== job.attempts || r.state !== 'pending') return false;
      Object.assign(r, { runAt, attempts, leaseUntil: null, lastError: error ?? r.lastError });
      return true;
    },
    async disableToken(userId) {
      disabled.push(userId);
      users.get(userId)!.tokenDisabled = true;
    },
    async fanOut() {
      return 0;
    },
  };
  return { queue, rows, users, disabled, state, add };
}

export const user = (over: Partial<User> = {}): User => ({
  id: 'u1', timeZone: 'UTC', quietStart: null, quietEnd: null, optOut: [], marketingCap: 0, deviceToken: 'tok', tokenDisabled: false, ...over,
});

/** Provider that answers from a script and records every call. */
export function fakeProvider(script: (job: Job, call: number) => SendResult | Promise<SendResult> = () => ({ kind: 'sent' })) {
  const calls: { id: string; token: string }[] = [];
  const provider: Provider = {
    async send(job, token) {
      calls.push({ id: job.id, token });
      return script(job, calls.length);
    },
  };
  return { provider, calls };
}
