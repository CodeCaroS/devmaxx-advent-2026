import { nextRun, parseCron } from './cron.ts';
import type { Database, Query } from './pg.ts';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedules (
    name text PRIMARY KEY,
    cron text NOT NULL,
    zone text NOT NULL,
    handler text NOT NULL,
    payload jsonb NOT NULL,
    next_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- One key, one job. For schedules it contains the planned time, so no run is ever planned twice.
    key text UNIQUE,
    handler text NOT NULL,
    payload jsonb NOT NULL,
    due_at timestamptz NOT NULL,
    run_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','dead')),
    attempt int NOT NULL DEFAULT 0,
    max_attempts int NOT NULL,
    lease_until timestamptz,
    worker text,
    error text,
    finished_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS jobs_queued ON jobs (run_at) WHERE status = 'queued';
  CREATE INDEX IF NOT EXISTS jobs_running ON jobs (lease_until) WHERE status = 'running';
`;

export interface Job {
  id: string;
  key: string | null;
  handler: string;
  payload: Record<string, unknown>;
  /** Also the fence: whoever holds an older attempt can no longer finish the job. */
  attempt: number;
  maxAttempts: number;
}
const COLUMNS = `id, key, handler, payload, attempt, max_attempts AS "maxAttempts"`;

export function createQueue(db: Database) {
  const add = async (query: Query, job: { key?: string | null; handler: string; payload: object; at: Date | null; maxAttempts: number }) => {
    const { rows } = await query(
      `INSERT INTO jobs (key, handler, payload, due_at, run_at, max_attempts) SELECT $1, $2, $3, t, t, $5 FROM (SELECT coalesce($4::timestamptz, now()) AS t) x
       ON CONFLICT (key) DO NOTHING RETURNING id`,
      [job.key ?? null, job.handler, JSON.stringify(job.payload), job.at, job.maxAttempts],
    );
    return (rows[0]?.id as string) ?? null;
  };

  return {
    /** Returns the id, or the id of the job that already has this key. */
    async enqueue(job: { key?: string; handler: string; payload: object; at?: Date; maxAttempts?: number }) {
      const id = await add(db.query, { ...job, at: job.at ?? null, maxAttempts: job.maxAttempts ?? 5 });
      if (id) return { id, created: true };
      return { id: (await db.query('SELECT id FROM jobs WHERE key = $1', [job.key])).rows[0].id as string, created: false };
    },
    async get(id: string) {
      const { rows } = await db.query(`SELECT ${COLUMNS}, status, due_at AS "dueAt", run_at AS "runAt", worker, error, finished_at AS "finishedAt" FROM jobs WHERE id = $1`, [id]);
      return rows[0] ?? null;
    },
    /** For a human who has fixed the cause. */
    async retryDead(id: string) {
      return (await db.query(`UPDATE jobs SET status = 'queued', run_at = now(), max_attempts = attempt + 5 WHERE id = $1 AND status = 'dead'`, [id])).rowCount === 1;
    },
    /** The same schedule again (every start of an app does that) changes nothing: a run that is due stays due. */
    async setSchedule(s: { name: string; cron: string; zone: string; handler: string; payload: object }, now = Date.now()) {
      const next = nextRun(parseCron(s.cron), s.zone, now);
      if (next === null) throw new Error('This schedule never runs');
      const { rows } = await db.query(
        `INSERT INTO schedules VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name) DO UPDATE SET cron = $2, zone = $3, handler = $4, payload = $5,
           next_at = CASE WHEN schedules.cron = $2 AND schedules.zone = $3 THEN schedules.next_at ELSE $6 END
         RETURNING next_at`,
        [s.name, s.cron, s.zone, s.handler, JSON.stringify(s.payload), new Date(next)],
      );
      return rows[0].next_at as Date;
    },
    removeSchedule: async (name: string) => (await db.query('DELETE FROM schedules WHERE name = $1', [name])).rowCount === 1,
    schedules: async () => (await db.query('SELECT name, cron, zone, handler, payload, next_at AS "nextAt" FROM schedules ORDER BY next_at')).rows,

    /**
     * Turns due schedules into jobs. Any worker may do it: the row lock keeps them apart, and job and next time are
     * written together. After a long outage a missed schedule runs once, not once for every missed time.
     */
    async plan() {
      return db.tx(async (query) => {
        const { rows } = await query(`SELECT *, now() AS now FROM schedules WHERE next_at <= now() ORDER BY next_at LIMIT 100 FOR UPDATE SKIP LOCKED`);
        for (const s of rows) {
          await add(query, { key: `${s.name}@${s.next_at.toISOString()}`, handler: s.handler, payload: s.payload, at: s.next_at, maxAttempts: 5 });
          const next = nextRun(parseCron(s.cron), s.zone, s.now.getTime());
          if (next === null) await query('DELETE FROM schedules WHERE name = $1', [s.name]);
          else await query('UPDATE schedules SET next_at = $2 WHERE name = $1', [s.name, new Date(next)]);
        }
        return rows.length;
      });
    },

    async claim(worker: string, limit: number, leaseMs: number): Promise<Job[]> {
      const { rows } = await db.query(
        `UPDATE jobs SET status = 'running', attempt = attempt + 1, worker = $1, lease_until = now() + $3 * interval '1 millisecond'
         WHERE id IN (SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now() ORDER BY run_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING ${COLUMNS}`,
        [worker, limit, leaseMs],
      );
      return rows;
    },
    /** Extends the leases. Returns the jobs that are still ours. */
    async heartbeat(jobs: Job[], leaseMs: number): Promise<Set<string>> {
      const { rows } = await db.query(
        `UPDATE jobs SET lease_until = now() + $3 * interval '1 millisecond' FROM unnest($1::bigint[], $2::int[]) AS mine(id, attempt)
         WHERE jobs.id = mine.id AND jobs.attempt = mine.attempt AND status = 'running' RETURNING jobs.id`,
        [jobs.map((j) => j.id), jobs.map((j) => j.attempt), leaseMs],
      );
      return new Set(rows.map((r) => r.id));
    },
    /** false: the lease was lost and somebody else has the job. */
    async done(job: Job) {
      return (await db.query(`UPDATE jobs SET status = 'done', finished_at = now(), lease_until = NULL, error = NULL WHERE id = $1 AND attempt = $2 AND status = 'running'`, [job.id, job.attempt])).rowCount === 1;
    },
    async failed(job: Job, error: string, retryInMs: number) {
      await db.query(
        `UPDATE jobs SET status = CASE WHEN attempt >= max_attempts THEN 'dead' ELSE 'queued' END, error = left($3, 500), lease_until = NULL, run_at = now() + $4 * interval '1 millisecond'
         WHERE id = $1 AND attempt = $2 AND status = 'running'`,
        [job.id, job.attempt, error, retryInMs],
      );
    },
    /** Jobs of crashed workers go back into the queue. A job that kills its worker every time ends up dead, not in a loop. */
    async rescue() {
      const { rowCount } = await db.query(
        `UPDATE jobs SET status = CASE WHEN attempt >= max_attempts THEN 'dead' ELSE 'queued' END, error = 'Worker ' || worker || ' disappeared', run_at = now(), lease_until = NULL
         WHERE id IN (SELECT id FROM jobs WHERE status = 'running' AND lease_until < now() LIMIT 1000 FOR UPDATE SKIP LOCKED)`,
      );
      return rowCount ?? 0;
    },
    async stats() {
      const { rows } = await db.query(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
      const { rows: late } = await db.query(`SELECT coalesce(extract(epoch FROM now() - min(run_at)), 0)::float8 AS s FROM jobs WHERE status = 'queued' AND run_at <= now()`);
      return { ...Object.fromEntries(rows.map((r) => [r.status, r.n])), oldestWaitingSeconds: late[0].s };
    },
    purge: async (days: number) => void (await db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - $1 * interval '1 day'`, [days])),
  };
}
export type Queue = ReturnType<typeof createQueue>;
