import pg from 'pg';
import type { Database, Post } from './feed.ts';

const toPost = (r: { id: string; author: string; body: string; created_at: Date }): Post => ({
  id: Number(r.id),
  author: Number(r.author),
  body: r.body,
  createdAt: r.created_at.toISOString(),
});
const ids = (rows: { id: string }[]) => rows.map((r) => Number(r.id));

export async function connectDatabase(url: string, celebrityThreshold: number) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 1000,
    query_timeout: 2000,
    // A worker that freezes while it holds a job must not keep the job locked forever.
    idle_in_transaction_session_timeout: 10000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The advisory lock lets replicas that start together create the tables one after the other.
  await pool.query(`SELECT pg_advisory_xact_lock(hashtext('news-feed schema'));
  CREATE TABLE IF NOT EXISTS accounts (
    id bigint PRIMARY KEY,
    follower_count int NOT NULL DEFAULT 0,
    celebrity boolean NOT NULL DEFAULT false -- never reset: see README, "Grenzen"
  );
  CREATE TABLE IF NOT EXISTS follows (
    followee bigint NOT NULL,
    follower bigint NOT NULL,
    PRIMARY KEY (followee, follower) -- fan-out walks the followers of one author
  );
  CREATE INDEX IF NOT EXISTS follows_by_follower ON follows (follower, followee);
  CREATE TABLE IF NOT EXISTS posts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    author bigint NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS posts_by_author ON posts (author, id DESC);
  CREATE TABLE IF NOT EXISTS fanout_jobs (
    post_id bigint PRIMARY KEY,
    author bigint NOT NULL,
    push boolean NOT NULL,
    next_follower bigint NOT NULL DEFAULT 0,
    attempts int NOT NULL DEFAULT 0,
    retry_at timestamptz NOT NULL DEFAULT now()
  )`);

  const db: Database = {
    async createPost(author, body) {
      // One statement is one transaction: the job exists exactly when the post does.
      // A post of a celebrity gets a job without push: it only fills the author's list.
      const { rows } = await pool.query(
        `WITH p AS (INSERT INTO posts (author, body) VALUES ($1, $2) RETURNING id, author, body, created_at),
              j AS (INSERT INTO fanout_jobs (post_id, author, push)
                    SELECT p.id, p.author, NOT COALESCE((SELECT celebrity FROM accounts WHERE id = $1), false) FROM p)
         SELECT * FROM p`,
        [author, body],
      );
      return toPost(rows[0]);
    },

    async deletePost(user, id) {
      const { rows } = await pool.query(
        `WITH d AS (UPDATE posts SET deleted_at = now() WHERE id = $1 AND author = $2 AND deleted_at IS NULL RETURNING id)
         SELECT (SELECT count(*) FROM d)::int AS deleted,
                EXISTS (SELECT 1 FROM posts WHERE id = $1 AND deleted_at IS NULL AND author <> $2) AS foreign_post`,
        [id, user],
      );
      return rows[0].deleted === 1 ? 'deleted' : rows[0].foreign_post ? 'forbidden' : 'missing';
    },

    async follow(follower, followee) {
      // Follow row and counter change in one statement. The flag flips once the count reaches the threshold.
      const { rows } = await pool.query(
        `WITH ins AS (INSERT INTO follows (followee, follower) VALUES ($2, $1) ON CONFLICT DO NOTHING RETURNING 1)
         INSERT INTO accounts (id, follower_count, celebrity) SELECT $2, 1, 1 >= $3::int FROM ins
         ON CONFLICT (id) DO UPDATE SET follower_count = accounts.follower_count + 1,
           celebrity = accounts.celebrity OR accounts.follower_count + 1 >= $3::int
         RETURNING celebrity`,
        [follower, followee, celebrityThreshold],
      );
      return rows[0] ? { celebrity: rows[0].celebrity as boolean } : null;
    },

    async unfollow(follower, followee) {
      const { rowCount } = await pool.query(
        `WITH del AS (DELETE FROM follows WHERE follower = $1 AND followee = $2 RETURNING 1)
         UPDATE accounts SET follower_count = follower_count - 1 WHERE id = $2 AND EXISTS (SELECT 1 FROM del)`,
        [follower, followee],
      );
      return rowCount === 1;
    },

    async celebrityFollowees(user) {
      const { rows } = await pool.query(
        'SELECT f.followee AS id FROM follows f JOIN accounts a ON a.id = f.followee WHERE f.follower = $1 AND a.celebrity',
        [user],
      );
      return ids(rows);
    },

    async timelineIds(user, n) {
      const { rows } = await pool.query(
        `SELECT id FROM posts WHERE deleted_at IS NULL AND (author = $1 OR author IN
           (SELECT f.followee FROM follows f JOIN accounts a ON a.id = f.followee WHERE f.follower = $1 AND NOT a.celebrity))
         ORDER BY id DESC LIMIT $2`,
        [user, n],
      );
      return ids(rows);
    },

    async authorIds(author, n) {
      const { rows } = await pool.query('SELECT id FROM posts WHERE author = $1 AND deleted_at IS NULL ORDER BY id DESC LIMIT $2', [author, n]);
      return ids(rows);
    },

    async hydrate(user, postIds) {
      // The follow check here is what makes unfollow instant without touching any timeline.
      const { rows } = await pool.query(
        `SELECT id, author, body, created_at FROM posts p
         WHERE id = ANY($2::bigint[]) AND deleted_at IS NULL
           AND (author = $1 OR EXISTS (SELECT 1 FROM follows f WHERE f.follower = $1 AND f.followee = p.author))
         ORDER BY id DESC`,
        [user, postIds],
      );
      return rows.map(toPost);
    },

    async feedFromDb(user, before, n) {
      const { rows } = await pool.query(
        `SELECT p.id, p.author, p.body, p.created_at FROM posts p
         WHERE p.deleted_at IS NULL AND ($2::bigint IS NULL OR p.id < $2)
           AND (p.author = $1 OR p.author IN (SELECT followee FROM follows WHERE follower = $1))
         ORDER BY p.id DESC LIMIT $3`,
        [user, before, n],
      );
      return rows.map(toPost);
    },

    async runFanoutBatch(size, work) {
      const client = await pool.connect();
      let claimed: number | null = null;
      try {
        await client.query('BEGIN');
        // Locked rows of other workers are skipped, so workers never wait for each other or repeat a job.
        const { rows } = await client.query(
          `SELECT j.post_id, j.author, j.push, j.next_follower, p.deleted_at IS NOT NULL AS deleted
           FROM fanout_jobs j JOIN posts p ON p.id = j.post_id
           WHERE j.retry_at <= now() ORDER BY j.post_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
        );
        const job = rows[0];
        if (!job) {
          await client.query('COMMIT');
          return false;
        }
        claimed = Number(job.post_id);
        if (job.deleted) {
          await client.query('DELETE FROM fanout_jobs WHERE post_id = $1', [claimed]);
        } else {
          const followers = job.push
            ? ids((await client.query('SELECT follower AS id FROM follows WHERE followee = $1 AND follower > $2 ORDER BY follower LIMIT $3', [job.author, job.next_follower, size])).rows)
            : [];
          await work({ postId: claimed, author: Number(job.author), followers });
          // Progress is saved in the same transaction as the end of the batch. A crash repeats the batch.
          if (followers.length < size) await client.query('DELETE FROM fanout_jobs WHERE post_id = $1', [claimed]);
          else await client.query('UPDATE fanout_jobs SET next_follower = $2 WHERE post_id = $1', [claimed, followers[followers.length - 1]]);
        }
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        // Back off, so one broken job (or a Redis outage) does not make every worker spin on the same row.
        if (claimed !== null) {
          await client
            .query("UPDATE fanout_jobs SET attempts = attempts + 1, retry_at = now() + LEAST(attempts + 1, 15) * interval '2 seconds' WHERE post_id = $1", [claimed])
            .catch(() => {});
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
  return {
    ...db,
    async backlog() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM fanout_jobs');
      return rows[0].n as number;
    },
    close: () => pool.end(),
  };
}
