import pg from 'pg';

export type Rendition = { width: number; height: number; videoKbps: number };
export type Video = {
  id: string;
  title: string;
  status: 'processing' | 'ready' | 'failed';
  reason: string | null;
  createdAt: Date;
  durationSeconds: number | null;
  readyAttempt: number | null;
  renditions: Rendition[] | null;
};
export type Job = { videoId: string; attempt: number; maxAttempts: number };
export type Ready = { durationSeconds: number; renditions: Rendition[] };

export type Db = {
  create(id: string, title: string, sizeBytes: number): Promise<void>;
  find(id: string): Promise<Video | null>;
  /** Takes the next job and leases it. Jobs whose lease ran out are taken over; each take is one attempt. */
  claim(worker: string, leaseMs: number): Promise<Job | null>;
  /** False means the lease is gone (another worker took over): stop working. */
  extend(job: Job, leaseMs: number): Promise<boolean>;
  /** Marks the video ready only if this attempt still holds the lease. */
  finish(job: Job, ready: Ready): Promise<boolean>;
  retryLater(job: Job, delayMs: number, error: string): Promise<boolean>;
  fail(job: Job, reason: string): Promise<boolean>;
};

const SCHEMA = `SELECT pg_advisory_xact_lock(hashtext('video-streaming schema'));
  CREATE TABLE IF NOT EXISTS videos (
    id text PRIMARY KEY,
    title text NOT NULL,
    status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
    reason text,
    size_bytes bigint NOT NULL,
    duration_seconds real,
    ready_attempt integer,
    renditions jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS jobs (
    video_id text PRIMARY KEY REFERENCES videos (id) ON DELETE CASCADE,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL DEFAULT 3,
    run_after timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    worker text,
    last_error text
  );
  CREATE INDEX IF NOT EXISTS jobs_open ON jobs (run_after) WHERE state IN ('queued', 'running')`;

export async function connectDb(url: string): Promise<Db & { close(): Promise<void> }> {
  // Same limits as in the other projects: a frozen database answers with an error, it does not hang a request.
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 2000, query_timeout: 5000 });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The pool does not listen while a connection is in use. Without this, losing it in a transaction would end the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  await pool.query(SCHEMA); // one string = one transaction, so the advisory lock serialises replicas
  // Every state change names the attempt it belongs to. A worker that lost its lease and wakes up later
  // matches no row, so it cannot overwrite what the worker that took over did.
  const mine = 'video_id = $1 AND attempts = $2 AND state = \'running\'';
  return {
    async create(id, title, sizeBytes) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        await client.query('INSERT INTO videos (id, title, size_bytes) VALUES ($1, $2, $3)', [id, title, sizeBytes]);
        await client.query('INSERT INTO jobs (video_id) VALUES ($1)', [id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch((e) => (broken = e));
        throw error;
      } finally {
        client.release(broken); // its transaction may still be open: throw it away
      }
    },
    async find(id) {
      const { rows } = await pool.query(
        `SELECT id, title, status, reason, created_at AS "createdAt", duration_seconds AS "durationSeconds",
                ready_attempt AS "readyAttempt", renditions FROM videos WHERE id = $1`,
        [id],
      );
      return rows[0] ?? null;
    },
    async claim(worker, leaseMs) {
      // Jobs that used up their attempts with expired leases (the worker kept dying) end as failed.
      await pool.query(
        `WITH dead AS (
           UPDATE jobs SET state = 'failed', last_error = 'worker stopped answering' || ' (attempt ' || attempts || ')'
           WHERE state = 'running' AND lease_until < now() AND attempts >= max_attempts RETURNING video_id
         ) UPDATE videos SET status = 'failed', reason = 'Processing kept failing, please upload again'
           FROM dead WHERE videos.id = dead.video_id`,
      );
      const { rows } = await pool.query(
        `UPDATE jobs SET state = 'running', attempts = attempts + 1, worker = $1, lease_until = now() + make_interval(secs => $2 / 1000.0)
         WHERE video_id = (
           SELECT video_id FROM jobs
           WHERE (state = 'queued' AND run_after <= now()) OR (state = 'running' AND lease_until < now() AND attempts < max_attempts)
           ORDER BY run_after FOR UPDATE SKIP LOCKED LIMIT 1
         ) RETURNING video_id AS "videoId", attempts AS attempt, max_attempts AS "maxAttempts"`,
        [worker, leaseMs],
      );
      return rows[0] ?? null;
    },
    async extend(job, leaseMs) {
      const result = await pool.query(`UPDATE jobs SET lease_until = now() + make_interval(secs => $3 / 1000.0) WHERE ${mine}`, [job.videoId, job.attempt, leaseMs]);
      return result.rowCount === 1;
    },
    async finish(job, ready) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const done = await client.query(`UPDATE jobs SET state = 'done', lease_until = NULL WHERE ${mine}`, [job.videoId, job.attempt]);
        if (done.rowCount !== 1) {
          await client.query('ROLLBACK');
          return false;
        }
        await client.query(
          `UPDATE videos SET status = 'ready', reason = NULL, ready_attempt = $2, duration_seconds = $3, renditions = $4 WHERE id = $1`,
          [job.videoId, job.attempt, ready.durationSeconds, JSON.stringify(ready.renditions)],
        );
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK').catch((e) => (broken = e));
        throw error;
      } finally {
        client.release(broken); // its transaction may still be open: throw it away
      }
    },
    async retryLater(job, delayMs, error) {
      const result = await pool.query(
        `UPDATE jobs SET state = 'queued', lease_until = NULL, last_error = $3, run_after = now() + make_interval(secs => $4 / 1000.0) WHERE ${mine}`,
        [job.videoId, job.attempt, error, delayMs],
      );
      return result.rowCount === 1;
    },
    async fail(job, reason) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const done = await client.query(`UPDATE jobs SET state = 'failed', lease_until = NULL, last_error = $3 WHERE ${mine}`, [job.videoId, job.attempt, reason]);
        if (done.rowCount === 1) await client.query(`UPDATE videos SET status = 'failed', reason = $2 WHERE id = $1`, [job.videoId, reason]);
        await client.query('COMMIT');
        return done.rowCount === 1;
      } catch (error) {
        await client.query('ROLLBACK').catch((e) => (broken = e));
        throw error;
      } finally {
        client.release(broken); // its transaction may still be open: throw it away
      }
    },
    close: () => pool.end(),
  };
}
