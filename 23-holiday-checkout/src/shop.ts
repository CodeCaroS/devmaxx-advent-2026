import type { Database } from './pg.ts';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS products (
    sku text PRIMARY KEY,
    name text NOT NULL,
    price_cents int NOT NULL,
    stock int NOT NULL CHECK (stock >= 0) -- the last line of defence against selling what is not there
  );
  CREATE TABLE IF NOT EXISTS orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key text NOT NULL UNIQUE,
    sku text NOT NULL,
    quantity int NOT NULL,
    amount_cents int NOT NULL,
    card text NOT NULL,
    status text NOT NULL DEFAULT 'reserved', -- then paid, declined or expired
    attempts int NOT NULL DEFAULT 0,
    next_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS orders_open ON orders (next_at) WHERE status = 'reserved';
`;

export type Final = 'paid' | 'declined' | 'expired';
export interface Order {
  id: string;
  sku: string;
  quantity: number;
  amountCents: number;
  status: 'reserved' | Final;
}
export interface Due {
  id: string;
  attempt: number;
  amountCents: number;
  card: string;
  overdue: boolean;
}
export type Placed = { result: 'created' | 'known'; order: Order } | { result: 'mismatch' | 'sold-out' | 'unknown-product' };

const toOrder = (r: any): Order => ({ id: r.id, sku: r.sku, quantity: r.quantity, amountCents: r.amount_cents, status: r.status });

export function createShop(db: Database) {
  return {
    /** Takes the goods from the shelf and writes the order, in one statement: both or nothing. */
    async place(o: { key: string; sku: string; quantity: number; card: string }): Promise<Placed> {
      const { rows } = await db
        .query(
          `WITH taken AS (UPDATE products SET stock = stock - $3 WHERE sku = $2 AND stock >= $3 RETURNING price_cents)
           INSERT INTO orders (key, sku, quantity, amount_cents, card) SELECT $1, $2, $3, price_cents * $3, $4 FROM taken RETURNING *`,
          [o.key, o.sku, o.quantity, o.card],
        )
        // The key exists already: Postgres takes the whole statement back, the goods too.
        .catch((e) => (e.code === '23505' ? { rows: [] } : Promise.reject(e)));
      if (rows[0]) return { result: 'created', order: toOrder(rows[0]) };
      const known = (await db.query('SELECT * FROM orders WHERE key = $1', [o.key])).rows[0];
      if (known) return known.sku === o.sku && known.quantity === o.quantity && known.card === o.card ? { result: 'known', order: toOrder(known) } : { result: 'mismatch' };
      const product = await db.query('SELECT 1 FROM products WHERE sku = $1', [o.sku]);
      return { result: product.rowCount ? 'sold-out' : 'unknown-product' };
    },
    order: async (id: string): Promise<Order | null> => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows.map(toOrder)[0] ?? null,
    products: async () => (await db.query('SELECT sku, name, price_cents AS "priceCents", stock FROM products ORDER BY sku')).rows,
    putProduct: async (p: { sku: string; name: string; priceCents: number; stock: number }) =>
      void (await db.query('INSERT INTO products VALUES ($1, $2, $3, $4) ON CONFLICT (sku) DO UPDATE SET name = $2, price_cents = $3, stock = $4', [p.sku, p.name, p.priceCents, p.stock])),

    /** Orders whose turn it is. They come back by themselves after leaseMs, should the cashier die. */
    async claim(limit: number, leaseMs: number, holdMs: number): Promise<Due[]> {
      const { rows } = await db.query(
        `UPDATE orders SET attempts = attempts + 1, next_at = now() + $2 * interval '1 ms'
         WHERE id IN (SELECT id FROM orders WHERE status = 'reserved' AND next_at <= now() ORDER BY next_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING *, created_at < now() - $3 * interval '1 ms' AS overdue`,
        [limit, leaseMs, holdMs],
      );
      return rows.map((r) => ({ id: r.id, attempt: r.attempts, amountCents: r.amount_cents, card: r.card, overdue: r.overdue }));
    },
    postpone: async (due: Due, delayMs: number) =>
      void (await db.query(`UPDATE orders SET next_at = now() + $3 * interval '1 ms' WHERE id = $1 AND attempts = $2 AND status = 'reserved'`, [due.id, due.attempt, delayMs])),
    /** Ends an order once. If it was not paid, the goods go back on the shelf in the same step. */
    async finish(id: string, status: Final) {
      const { rowCount } = await db.query(
        `WITH done AS (UPDATE orders SET status = $2, finished_at = now() WHERE id = $1 AND status = 'reserved' RETURNING sku, quantity),
         back AS (UPDATE products p SET stock = stock + d.quantity FROM done d WHERE p.sku = d.sku AND $2 <> 'paid')
         SELECT 1 FROM done`,
        [id, status],
      );
      return rowCount === 1;
    },
    async stats() {
      const { rows } = await db.query(`SELECT status, count(*)::int AS n, sum(quantity)::int AS goods FROM orders GROUP BY status`);
      const oldest = await db.query(`SELECT extract(epoch FROM now() - min(created_at))::float AS age FROM orders WHERE status = 'reserved'`);
      return { orders: Object.fromEntries(rows.map((r) => [r.status, r.n])), goods: Object.fromEntries(rows.map((r) => [r.status, r.goods])), oldestOpenSeconds: oldest.rows[0].age ?? 0 };
    },
    ping: async () => void (await db.query('SELECT 1')),
  };
}
export type Shop = ReturnType<typeof createShop>;
