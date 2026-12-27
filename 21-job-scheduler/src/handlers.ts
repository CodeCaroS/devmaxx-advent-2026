import { setTimeout as sleep } from 'node:timers/promises';
import type { Database } from './pg.ts';
import type { Handler } from './worker.ts';

export const HANDLERS_SCHEMA = `
  -- Stands for the outside world: what really happened, and how often it was tried.
  CREATE TABLE IF NOT EXISTS outbox (idempotency_key text PRIMARY KEY, kind text NOT NULL, detail text NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(), tries int NOT NULL DEFAULT 1);
`;

/** Demo jobs. Each may run twice (a worker can die right after the work), so each passes on its key. */
export function createHandlers(db: Database): Record<string, Handler> {
  const deliver = (key: string, kind: string, detail: string) =>
    db.query('INSERT INTO outbox (idempotency_key, kind, detail) VALUES ($1, $2, $3) ON CONFLICT (idempotency_key) DO UPDATE SET tries = outbox.tries + 1', [key, kind, detail.slice(0, 200)]);
  return {
    async email({ to }, { idempotencyKey }) {
      await sleep(20);
      await deliver(idempotencyKey, 'email', String(to));
    },
    /** Fails as often as asked, then works. */
    async webhook({ url, failures = 0 }, { idempotencyKey, attempt }) {
      await sleep(20);
      if (attempt <= Number(failures)) throw new Error('Receiver answered 500');
      await deliver(idempotencyKey, 'webhook', String(url));
    },
    /** Takes a while and checks between the steps whether it is still its job. */
    async report({ seconds = 5 }, { idempotencyKey, signal }) {
      for (let i = 0; i < Math.min(600, Number(seconds)); i++) await sleep(1000, undefined, { signal });
      await deliver(idempotencyKey, 'report', `${seconds} s`);
    },
  };
}
export const HANDLER_NAMES = ['email', 'webhook', 'report'];
