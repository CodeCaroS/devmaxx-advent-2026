import pg from 'pg';
import type { Database } from './suggest.ts';

export function connectDatabase(url: string, halfLifeMs: number): Database & { prune(minHits: number): Promise<void>; close(): Promise<void> } {
  const pool = new pg.Pool({
    connectionString: url,
    max: 4,
    // A frozen database must not freeze a rebuild or the shutdown: give up after a few seconds.
    connectionTimeoutMillis: 1000,
    query_timeout: 5000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));

  // Created on first use, not at start: the app starts and answers 503 while the database is away,
  // and the table appears when it comes back. The advisory lock lets replicas that start together
  // create it one after the other (parallel CREATE TABLE IF NOT EXISTS can still collide).
  let schema: Promise<unknown> | null = null;
  const ready = () =>
    (schema ??= pool
      .query(`SELECT pg_advisory_xact_lock(hashtext('autocomplete schema'));
        CREATE TABLE IF NOT EXISTS search_terms (
          term text COLLATE "C" PRIMARY KEY,
          hits bigint NOT NULL,
          score double precision NOT NULL, -- decayed value as of scored_at
          scored_at timestamptz NOT NULL
        )`)
      .catch((error) => {
        schema = null;
        throw error;
      }));

  return {
    async loadTerms(minHits, after, limit) {
      await ready();
      const { rows } = await pool.query(
        `SELECT term, score, hits::float8 AS hits, (extract(epoch FROM scored_at) * 1000)::float8 AS "scoredAt"
         FROM search_terms WHERE hits >= $1 AND term > $2 ORDER BY term LIMIT $3`,
        [minHits, after, limit],
      );
      return rows;
    },
    async addSearches(counts) {
      await ready();
      // Decay on write: the old score is first multiplied by 0.5^(age / half-life), then the new searches are added.
      // Sorted by term, so two replicas writing overlapping batches lock rows in the same order and cannot deadlock.
      await pool.query(
        `INSERT INTO search_terms AS t (term, hits, score, scored_at)
         SELECT term, n, n, now() FROM unnest($1::text[], $2::int[]) AS b(term, n) ORDER BY term
         ON CONFLICT (term) DO UPDATE SET
           hits = t.hits + EXCLUDED.hits,
           score = t.score * power(0.5, extract(epoch FROM now() - t.scored_at) * 1000 / $3) + EXCLUDED.score,
           scored_at = now()`,
        [[...counts.keys()], [...counts.values()], halfLifeMs],
      );
    },
    /** Terms that never reached the minimum and were not searched for a month: private one-offs do not pile up. */
    async prune(minHits) {
      await ready();
      await pool.query("DELETE FROM search_terms WHERE hits < $1 AND scored_at < now() - interval '30 days'", [minHits]);
    },
    close: () => pool.end(),
  };
}
