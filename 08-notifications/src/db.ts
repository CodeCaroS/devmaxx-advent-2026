import pg from 'pg';
import type { Priority, User } from './policy.ts';

export interface Settings {
  timeZone: string;
  quietStart: string | null;
  quietEnd: string | null;
  optOut: string[];
  marketingCap: number;
  deviceToken: string | null;
}

export interface NewNotification {
  dedupeKey: string;
  userId: string;
  category: string;
  priority: Priority;
  title: string;
  body: string;
  expiresAt: number;
}

export interface Api {
  upsertUser(id: string, s: Settings): Promise<void>;
  user(id: string): Promise<(User & { tokenDisabledAt: number | null }) | null>;
  /** created is false if the dedupe key existed; the stored row is returned either way. */
  createNotification(n: NewNotification, now: number): Promise<{ created: boolean; row: Record<string, unknown> }>;
  notification(id: string): Promise<Record<string, unknown> | null>;
  createCampaign(c: { dedupeKey: string; category: string; title: string; body: string; expiresAt: number }, now: number): Promise<{ created: boolean; row: Record<string, unknown> }>;
  campaign(id: string): Promise<Record<string, unknown> | null>;
  stats(): Promise<Record<string, unknown>>;
  ping(): Promise<void>;
}

export function createPool(url: string) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 1000,
    // A frozen database must not freeze the API or a worker's shutdown.
    query_timeout: 3000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  return pool;
}

export async function migrate(pool: pg.Pool) {
  // Replicas start together; the advisory lock lets them create the schema one after the other (see 05).
  await pool.query(`SELECT pg_advisory_xact_lock(hashtext('notifications schema'));
  CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    time_zone text NOT NULL DEFAULT 'UTC',
    quiet_start text,
    quiet_end text,
    opt_out text[] NOT NULL DEFAULT '{}',
    marketing_cap int NOT NULL DEFAULT 3,
    device_token text,
    token_disabled_at timestamptz
  );
  CREATE TABLE IF NOT EXISTS campaigns (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    dedupe_key text NOT NULL UNIQUE,
    category text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    expires_at timestamptz NOT NULL,
    cursor text NOT NULL DEFAULT '',
    enqueued int NOT NULL DEFAULT 0,
    state text NOT NULL DEFAULT 'running',
    created_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    dedupe_key text NOT NULL UNIQUE,
    user_id text NOT NULL,
    category text NOT NULL,
    priority text NOT NULL CHECK (priority IN ('urgent', 'marketing')),
    title text NOT NULL,
    body text NOT NULL,
    expires_at timestamptz NOT NULL,
    campaign_id uuid,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'dropped', 'dead')),
    reason text,
    run_at timestamptz NOT NULL,
    attempts int NOT NULL DEFAULT 0,
    lease_until timestamptz,
    last_error text,
    created_at timestamptz NOT NULL,
    sent_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS notifications_queue ON notifications (priority, run_at) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS notifications_cap ON notifications (user_id, sent_at) WHERE state = 'sent' AND priority = 'marketing';
  CREATE INDEX IF NOT EXISTS notifications_campaign ON notifications (campaign_id) WHERE campaign_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS rate_bucket (
    id int PRIMARY KEY CHECK (id = 1),
    tokens float8 NOT NULL,
    updated_at timestamptz NOT NULL
  );
  INSERT INTO rate_bucket VALUES (1, 0, now()) ON CONFLICT DO NOTHING`);
}

const ms = (d: Date | null) => (d ? d.getTime() : null);
const publicRow = (r: Record<string, any>) => ({
  id: r.id, dedupeKey: r.dedupe_key, userId: r.user_id, category: r.category, priority: r.priority,
  state: r.state, reason: r.reason, attempts: r.attempts, runAt: r.run_at.toISOString(),
  expiresAt: r.expires_at.toISOString(), createdAt: r.created_at.toISOString(), sentAt: r.sent_at?.toISOString() ?? null,
  title: r.title, body: r.body, lastError: r.last_error, campaignId: r.campaign_id,
});

export function createApiDb(pool: pg.Pool): Api {
  return {
    async upsertUser(id, s) {
      await pool.query(
        `INSERT INTO users (id, time_zone, quiet_start, quiet_end, opt_out, marketing_cap, device_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET time_zone = $2, quiet_start = $3, quiet_end = $4, opt_out = $5, marketing_cap = $6,
           device_token = $7,
           token_disabled_at = CASE WHEN users.device_token IS NOT DISTINCT FROM $7 THEN users.token_disabled_at END`,
        [id, s.timeZone, s.quietStart, s.quietEnd, s.optOut, s.marketingCap, s.deviceToken],
      );
    },
    async user(id) {
      const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
      const r = rows[0];
      return r && {
        id: r.id, timeZone: r.time_zone, quietStart: r.quiet_start, quietEnd: r.quiet_end, optOut: r.opt_out,
        marketingCap: r.marketing_cap, deviceToken: r.device_token, tokenDisabled: r.token_disabled_at !== null,
        tokenDisabledAt: ms(r.token_disabled_at),
      };
    },
    async createNotification(n, now) {
      // The unique key decides, not a SELECT before it: parallel requests with one key create one row.
      const ins = await pool.query(
        `INSERT INTO notifications (dedupe_key, user_id, category, priority, title, body, expires_at, run_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
        [n.dedupeKey, n.userId, n.category, n.priority, n.title, n.body, new Date(n.expiresAt), new Date(now)],
      );
      if (ins.rows[0]) return { created: true, row: publicRow(ins.rows[0]) };
      const { rows } = await pool.query('SELECT * FROM notifications WHERE dedupe_key = $1', [n.dedupeKey]);
      return { created: false, row: publicRow(rows[0]) };
    },
    async notification(id) {
      const { rows } = await pool.query('SELECT * FROM notifications WHERE id = $1', [id]);
      return rows[0] ? publicRow(rows[0]) : null;
    },
    async createCampaign(c, now) {
      const camp = (r: Record<string, any>) => ({ id: r.id, dedupeKey: r.dedupe_key, category: r.category, title: r.title, body: r.body, state: r.state, enqueued: r.enqueued, expiresAt: r.expires_at.toISOString() });
      const ins = await pool.query(
        `INSERT INTO campaigns (dedupe_key, category, title, body, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
        [c.dedupeKey, c.category, c.title, c.body, new Date(c.expiresAt), new Date(now)],
      );
      if (ins.rows[0]) return { created: true, row: camp(ins.rows[0]) };
      const { rows } = await pool.query('SELECT * FROM campaigns WHERE dedupe_key = $1', [c.dedupeKey]);
      return { created: false, row: camp(rows[0]) };
    },
    async campaign(id) {
      const { rows } = await pool.query('SELECT id, state, enqueued, expires_at FROM campaigns WHERE id = $1', [id]);
      if (!rows[0]) return null;
      const counts = await pool.query('SELECT state, count(*)::int AS n FROM notifications WHERE campaign_id = $1 GROUP BY state', [id]);
      return { id, state: rows[0].state, enqueued: rows[0].enqueued, notifications: Object.fromEntries(counts.rows.map((c) => [c.state, c.n])) };
    },
    async stats() {
      // Full scans: fine for a demo, a real system would read counters.
      const { rows } = await pool.query('SELECT priority, state, count(*)::int AS n FROM notifications GROUP BY 1, 2');
      const { rows: [p] } = await pool.query(`SELECT
          count(*) FILTER (WHERE run_at <= now())::int AS due,
          count(*) FILTER (WHERE run_at > now() AND attempts > 0)::int AS retry,
          count(*) FILTER (WHERE run_at > now() AND attempts = 0)::int AS deferred
        FROM notifications WHERE state = 'pending'`);
      return { notifications: rows.map((r) => ({ priority: r.priority, state: r.state, count: r.n })), pending: { due: p.due, waitingForRetry: p.retry, deferred: p.deferred } };
    },
    async ping() {
      await pool.query('SELECT 1');
    },
  };
}
