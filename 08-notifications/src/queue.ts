import type pg from 'pg';
import type { Job, Priority, User } from './policy.ts';

export type Outcome = { state: 'sent' } | { state: 'dropped'; reason: string } | { state: 'dead'; reason: string };

/** Everything the worker needs from the database. Every write is fenced by the attempt number of the claim. */
export interface Queue {
  takeTokens(n: number, keep: number, now: number): Promise<number>;
  giveTokens(n: number): Promise<void>;
  claim(priority: Priority, n: number, now: number, leaseMs: number): Promise<Job[]>;
  users(ids: string[]): Promise<Map<string, User>>;
  recentMarketing(ids: string[], since: number): Promise<Map<string, number[]>>;
  finish(job: Job, outcome: Outcome, now: number, error?: string): Promise<boolean>;
  /** attempts is the new attempt count: unchanged for a retry, one less for a deferral that used no attempt. */
  reschedule(job: Job, runAt: number, attempts: number, error: string | null): Promise<boolean>;
  disableToken(userId: string, token: string, now: number): Promise<void>;
  /** Puts the next batch of one running campaign into the queue. Returns the number of rows. */
  fanOut(now: number, batch: number): Promise<number>;
}

export function createQueue(pool: pg.Pool, rate: { perSecond: number; burst: number }): Queue {
  return {
    async takeTokens(n, keep, now) {
      // Token bucket in one row, shared by all workers. keep leaves tokens for urgent messages.
      const { rows } = await pool.query(
        `WITH b AS (
           SELECT LEAST($4::float8, tokens + GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - updated_at))) * $5::float8) AS t
           FROM rate_bucket WHERE id = 1 FOR UPDATE
         ), g AS (SELECT t, GREATEST(0, LEAST($2::int, FLOOR(t - $3::float8)))::int AS n FROM b)
         UPDATE rate_bucket SET tokens = g.t - g.n, updated_at = GREATEST(updated_at, $1::timestamptz)
         FROM g WHERE id = 1 RETURNING g.n`,
        [new Date(now), n, keep, rate.burst, rate.perSecond],
      );
      return rows[0].n;
    },
    async giveTokens(n) {
      await pool.query('UPDATE rate_bucket SET tokens = LEAST($2::float8, tokens + $1::int) WHERE id = 1', [n, rate.burst]);
    },
    async claim(priority, n, now, leaseMs) {
      // One statement, no open transaction afterwards: the lease is the claim. A crashed worker's lease
      // runs out and the row is claimed again. attempts counts claims, so a job that kills every worker ends up dead.
      const { rows } = await pool.query(
        `UPDATE notifications SET lease_until = $3::timestamptz + make_interval(secs => $4::float8 / 1000), attempts = attempts + 1
         WHERE id IN (
           SELECT id FROM notifications
           WHERE state = 'pending' AND priority = $1 AND run_at <= $3 AND (lease_until IS NULL OR lease_until <= $3)
           ORDER BY run_at LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, category, priority, title, body, expires_at, attempts`,
        [priority, n, new Date(now), leaseMs],
      );
      return rows.map((r) => ({ id: r.id, userId: r.user_id, category: r.category, priority: r.priority, title: r.title, body: r.body, expiresAt: r.expires_at.getTime(), attempts: r.attempts }));
    },
    async users(ids) {
      const { rows } = await pool.query('SELECT * FROM users WHERE id = ANY($1)', [ids]);
      return new Map(rows.map((r) => [r.id, {
        id: r.id, timeZone: r.time_zone, quietStart: r.quiet_start, quietEnd: r.quiet_end, optOut: r.opt_out,
        marketingCap: r.marketing_cap, deviceToken: r.device_token, tokenDisabled: r.token_disabled_at !== null,
      }]));
    },
    async recentMarketing(ids, since) {
      const { rows } = await pool.query(
        `SELECT user_id, array_agg((EXTRACT(EPOCH FROM sent_at) * 1000)::float8 ORDER BY sent_at) AS times
         FROM notifications WHERE user_id = ANY($1) AND state = 'sent' AND priority = 'marketing' AND sent_at > $2 GROUP BY user_id`,
        [ids, new Date(since)],
      );
      return new Map(rows.map((r) => [r.user_id, r.times]));
    },
    async finish(job, outcome, now, error) {
      const r = await pool.query(
        `UPDATE notifications SET state = $3, reason = $4, last_error = COALESCE($6, last_error), lease_until = NULL,
           sent_at = CASE WHEN $3 = 'sent' THEN $5::timestamptz END
         WHERE id = $1 AND attempts = $2 AND state = 'pending'`,
        [job.id, job.attempts, outcome.state, 'reason' in outcome ? outcome.reason : null, new Date(now), error ?? null],
      );
      return r.rowCount === 1;
    },
    async reschedule(job, runAt, attempts, error) {
      const r = await pool.query(
        `UPDATE notifications SET run_at = $3, attempts = $4, lease_until = NULL, last_error = COALESCE($5, last_error)
         WHERE id = $1 AND attempts = $2 AND state = 'pending'`,
        [job.id, job.attempts, new Date(runAt), attempts, error],
      );
      return r.rowCount === 1;
    },
    async disableToken(userId, token, now) {
      await pool.query('UPDATE users SET token_disabled_at = $3 WHERE id = $1 AND device_token = $2', [userId, token, new Date(now)]);
    },
    async fanOut(now, batch) {
      // One statement = one transaction: rows and cursor move together, so a crash repeats the batch,
      // and the dedupe key (campaign id + user id) makes the repeat harmless. SKIP LOCKED: one worker per campaign.
      const { rows } = await pool.query(
        `WITH c AS (SELECT * FROM campaigns WHERE state = 'running' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED),
         b AS (SELECT u.id FROM users u, c WHERE u.id > c.cursor ORDER BY u.id LIMIT $2),
         ins AS (
           INSERT INTO notifications (dedupe_key, user_id, category, priority, title, body, expires_at, campaign_id, run_at, created_at)
           SELECT c.id || ':' || b.id, b.id, c.category, 'marketing', c.title, c.body, c.expires_at, c.id, $1, $1 FROM b, c
           ON CONFLICT (dedupe_key) DO NOTHING RETURNING 1
         ), upd AS (
           UPDATE campaigns SET cursor = COALESCE((SELECT max(id) FROM b), campaigns.cursor),
             enqueued = campaigns.enqueued + (SELECT count(*) FROM ins)::int,
             state = CASE WHEN (SELECT count(*) FROM b) < $2 THEN 'done' ELSE 'running' END
           FROM c WHERE campaigns.id = c.id RETURNING 1
         )
         SELECT (SELECT count(*) FROM b)::int AS n, (SELECT count(*) FROM upd)::int AS touched`,
        [new Date(now), batch],
      );
      return rows[0].n + rows[0].touched;
    },
  };
}
