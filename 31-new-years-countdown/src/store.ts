import { createBatcher } from './batch.ts';
import { createLoader } from './loader.ts';
import type { Database } from './pg.ts';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS cards (
    id text PRIMARY KEY,
    opens_at bigint NOT NULL,
    sealed text NOT NULL
  );
  -- Counters live apart: they change often, the cards never.
  CREATE TABLE IF NOT EXISTS clinks (
    card_id text PRIMARY KEY REFERENCES cards,
    n bigint NOT NULL
  ) WITH (fillfactor = 50);
  CREATE TABLE IF NOT EXISTS waves (
    opens_at bigint PRIMARY KEY,
    cards bigint NOT NULL
  ) WITH (fillfactor = 50);
`;

export interface StoredCard {
  id: string;
  opensAt: number;
  sealed: string;
}
export type Added = 'new' | 'known' | 'taken';
export type Store = ReturnType<typeof createStore>;

export function createStore(db: Database, { limit = 20_000 } = {}) {
  const read = async (ids: string[]) => {
    const { rows } = await db.query('SELECT id, opens_at, sealed FROM cards WHERE id = ANY($1)', [ids]);
    return new Map<string, StoredCard>(rows.map((r) => [r.id, { id: r.id, opensAt: Number(r.opens_at), sealed: r.sealed }]));
  };
  const add = createBatcher<StoredCard, Added>(
    async (cards) => {
      const fresh = await db.tx(async (query) => {
        // Sorted, so that two replicas with the same cards wait for each other instead of blocking each other.
        const { rows } = await query(
          `INSERT INTO cards SELECT * FROM unnest($1::text[], $2::bigint[], $3::text[]) AS c(id, opens_at, sealed) ORDER BY id
           ON CONFLICT DO NOTHING RETURNING id, opens_at`,
          [cards.map((c) => c.id), cards.map((c) => c.opensAt), cards.map((c) => c.sealed)],
        );
        const perWave = new Map<string, number>();
        for (const { opens_at } of rows) perWave.set(opens_at, (perWave.get(opens_at) ?? 0) + 1);
        if (perWave.size) {
          await query(
            `INSERT INTO waves SELECT * FROM unnest($1::bigint[], $2::bigint[]) AS w(opens_at, cards) ORDER BY opens_at
             ON CONFLICT (opens_at) DO UPDATE SET cards = waves.cards + excluded.cards`,
            [[...perWave.keys()], [...perWave.values()]],
          );
        }
        return new Set<string>(rows.map((r) => r.id));
      });
      const doubtful = cards.filter((c) => !fresh.has(c.id) || cards.some((d) => d !== c && d.id === c.id));
      const stored = doubtful.length ? await read(doubtful.map((c) => c.id)) : null;
      return cards.map((c) => {
        const there = stored?.get(c.id);
        if (there && there.sealed !== c.sealed) return 'taken';
        return fresh.delete(c.id) ? 'new' : 'known';
      });
    },
    { limit },
  );
  /** Waits a moment, so that thousands who touch the same card become one change. */
  const clink = createBatcher<{ id: string; now: number }, boolean>(
    async (wishes) => {
      const counts = new Map<string, number>();
      for (const { id } of wishes) counts.set(id, (counts.get(id) ?? 0) + 1);
      const { rows } = await db.query(
        `INSERT INTO clinks SELECT c.id, w.n FROM unnest($1::text[], $2::bigint[]) AS w(id, n) JOIN cards c USING (id) WHERE c.opens_at <= $3 ORDER BY c.id
         ON CONFLICT (card_id) DO UPDATE SET n = clinks.n + excluded.n RETURNING card_id`,
        [[...counts.keys()], [...counts.values()], Math.max(...wishes.map((w) => w.now))],
      );
      const known = new Set(rows.map((r) => r.card_id));
      return wishes.map((w) => known.has(w.id));
    },
    { max: 5000, waitMs: 200, limit },
  );
  return {
    add,
    clink,
    get: createLoader<StoredCard>(read),
    clinks: createLoader<number>(async (ids) => {
      const { rows } = await db.query('SELECT card_id, n FROM clinks WHERE card_id = ANY($1)', [ids]);
      return new Map(rows.map((r) => [r.card_id, Number(r.n)]));
    }),
    async cardsPerWave() {
      const { rows } = await db.query('SELECT opens_at, cards FROM waves');
      return new Map<number, number>(rows.map((r) => [Number(r.opens_at), Number(r.cards)]));
    },
    ping: () => db.query('SELECT 1'),
  };
}
