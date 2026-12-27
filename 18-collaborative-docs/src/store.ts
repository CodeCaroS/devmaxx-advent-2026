import type { Snapshot } from './crdt.ts';
import type { Database } from './pg.ts';
import type { Batch } from './session.ts';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS docs (name text PRIMARY KEY, seq int NOT NULL);
  -- The log is the document. seq has no gaps, because the row in docs is locked until commit.
  CREATE TABLE IF NOT EXISTS batches (
    doc text NOT NULL REFERENCES docs (name),
    seq int NOT NULL,
    site text NOT NULL,
    n int NOT NULL,
    ops jsonb NOT NULL,
    PRIMARY KEY (doc, seq),
    UNIQUE (doc, site, n)
  );
  -- Shortcut for opening a document: state after batch seq.
  CREATE TABLE IF NOT EXISTS snapshots (doc text PRIMARY KEY REFERENCES docs (name), seq int NOT NULL, state jsonb NOT NULL);
`;

export function createStore(db: Database) {
  return {
    /** Appends a batch and tells all instances. false: this batch was stored before. */
    async append(doc: string, site: string, n: number, ops: unknown[]) {
      try {
        await db.tx(async (query) => {
          const { rows } = await query('INSERT INTO docs VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET seq = docs.seq + 1 RETURNING seq', [doc]);
          await query('INSERT INTO batches VALUES ($1, $2, $3, $4, $5)', [doc, rows[0].seq, site, n, JSON.stringify(ops)]);
          await query(`SELECT pg_notify('docs', $1)`, [doc]);
        });
        return true;
      } catch (error) {
        if ((error as { code?: string }).code === '23505') return false;
        throw error;
      }
    },
    after: async (doc: string, seq: number, limit = 500): Promise<Batch[]> =>
      (await db.query('SELECT seq, site, n, ops FROM batches WHERE doc = $1 AND seq > $2 ORDER BY seq LIMIT $3', [doc, seq, limit])).rows,
    async snapshot(doc: string): Promise<{ seq: number; state: Snapshot }> {
      return (await db.query('SELECT seq, state FROM snapshots WHERE doc = $1', [doc])).rows[0] ?? { seq: 0, state: [] };
    },
    saveSnapshot: async (doc: string, seq: number, state: Snapshot) =>
      void (await db.query('INSERT INTO snapshots VALUES ($1, $2, $3) ON CONFLICT (doc) DO UPDATE SET seq = $2, state = $3 WHERE snapshots.seq < $2', [doc, seq, JSON.stringify(state)])),
    ping: async () => void (await db.query('SELECT 1')),
  };
}
export type Store = ReturnType<typeof createStore>;
