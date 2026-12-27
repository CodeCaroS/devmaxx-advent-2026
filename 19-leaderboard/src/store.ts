import type { Database } from './pg.ts';

/** Postgres holds the truth: the best score of each player and season. A season is a number, nobody has to open or close it. */
export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS scores (
    season int NOT NULL,
    player text NOT NULL,
    score int NOT NULL CHECK (score >= 0),
    achieved_at timestamptz NOT NULL,
    PRIMARY KEY (season, player)
  );
  CREATE INDEX IF NOT EXISTS scores_recent ON scores (season, achieved_at);
`;
export interface Entry {
  player: string;
  score: number;
  seconds: number;
}

export function createStore(db: Database, seasonSeconds: number) {
  // Always the clock of the database: with several app clocks a score could land in two seasons.
  const SEASON = `floor(extract(epoch FROM now()) / ${seasonSeconds})::int`;
  const SECONDS = `floor(extract(epoch FROM achieved_at) - season::float8 * ${seasonSeconds})::int AS seconds`;
  return {
    async season(): Promise<number> {
      return (await db.query(`SELECT ${SEASON} AS season`)).rows[0].season;
    },
    /** Keeps the better score. improved is false if this one was not better. */
    async submit(player: string, score: number) {
      const { rows } = await db.query(
        `INSERT INTO scores VALUES (${SEASON}, $1, $2, now())
         ON CONFLICT (season, player) DO UPDATE SET score = EXCLUDED.score, achieved_at = EXCLUDED.achieved_at WHERE scores.score < EXCLUDED.score
         RETURNING season, ${SECONDS}`,
        [player, score],
      );
      return rows[0] ? { improved: true as const, season: rows[0].season as number, entry: { player, score, seconds: rows[0].seconds as number } } : { improved: false as const };
    },
    /** Everything that changed since a moment, page by page. until is the moment to continue from next time. */
    async changedSince(season: number, since: string | null, after: string, limit: number): Promise<Entry[]> {
      const { rows } = await db.query(
        `SELECT player, score, ${SECONDS} FROM scores WHERE season = $1 AND player > $3 AND ($2::timestamptz IS NULL OR achieved_at > $2::timestamptz - interval '15 seconds') ORDER BY player LIMIT $4`,
        [season, since, after, limit],
      );
      return rows;
    },
    now: async (): Promise<string> => (await db.query('SELECT now()::text AS now')).rows[0].now,
  };
}
export type Store = ReturnType<typeof createStore>;
