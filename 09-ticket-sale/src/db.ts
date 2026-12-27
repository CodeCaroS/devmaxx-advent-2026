import pg from 'pg';
import type { Order, SeatDatabase, SeatView } from './shop.ts';

export type SeedOptions = { seatCount: number; priceCents: number };

export async function connectDatabase(url: string, seed: SeedOptions) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // A busy or frozen database must answer "try later" quickly, not queue requests without end.
    connectionTimeoutMillis: 1000,
    query_timeout: 4000,
    statement_timeout: 3000,
    lock_timeout: 2000,
    idle_in_transaction_session_timeout: 5000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The pool does not listen while a connection is in use. Without this, losing it in a transaction would end the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  // The fake provider is another system: it gets its own connections, so a busy seat database does not slow "the bank".
  const ledger = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 1000, statement_timeout: 3000 });
  ledger.on('error', () => {});

  // Replicas start at once; one query string is one transaction, the advisory lock lets them go one after the other.
  await pool.query(
    `SELECT pg_advisory_xact_lock(hashtext('ticket-sale schema'));
  CREATE TABLE IF NOT EXISTS seats (
    id int PRIMARY KEY,
    label text NOT NULL,
    price_cents int NOT NULL,
    held_by text,
    hold_until timestamptz,
    order_id uuid,
    sold_to text,
    CHECK ((order_id IS NULL) = (sold_to IS NULL))
  );
  CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    customer text NOT NULL,
    idem_key text NOT NULL,
    seat_ids int[] NOT NULL,
    amount_cents int NOT NULL,
    status text NOT NULL,
    payment_ref text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (customer, idem_key)
  );
  -- Last line of defence: whatever the application code does, a seat can be in one order item only.
  CREATE TABLE IF NOT EXISTS order_items (
    order_id uuid NOT NULL REFERENCES orders (id),
    seat_id int NOT NULL UNIQUE REFERENCES seats (id)
  );
  -- Ledger of the fake payment provider.
  CREATE TABLE IF NOT EXISTS charges (
    key text PRIMARY KEY,
    amount_cents int NOT NULL,
    refunded boolean NOT NULL DEFAULT false
  );
  INSERT INTO seats (id, label, price_cents)
    SELECT n, chr(65 + (n - 1) / 20) || ((n - 1) % 20 + 1), ${Number(seed.priceCents)}
    FROM generate_series(1, ${Number(seed.seatCount)}) AS n
    ON CONFLICT DO NOTHING`,
  );

  type Tx = pg.PoolClient;
  /** `fn` returns [result, commit]; false rolls back, for all-or-nothing work. */
  async function tx<R>(fn: (c: Tx) => Promise<[R, boolean]>): Promise<R> {
    const c = await pool.connect();
    let broken = false;
    try {
      await c.query('BEGIN');
      const [result, commit] = await fn(c);
      await c.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => (broken = true));
      throw error;
    } finally {
      c.release(broken);
    }
  }
  // Rows are locked in ascending id order by every transaction, so two buyers with overlapping seats cannot deadlock.
  const lockSeats = (c: Tx, ids: number[]) => c.query('SELECT id FROM seats WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);
  const toOrder = (r: any): Order => ({ id: r.id, customer: r.customer, seatIds: r.seat_ids, amountCents: r.amount_cents, status: r.status, paymentRef: r.payment_ref });

  const db: SeatDatabase = {
    async seatMap() {
      const { rows } = await pool.query(`SELECT id, label, price_cents,
        CASE WHEN order_id IS NOT NULL THEN 'sold'
             WHEN held_by IS NOT NULL AND hold_until > clock_timestamp() THEN 'held' ELSE 'free' END AS state
        FROM seats ORDER BY id`);
      return rows.map((r): SeatView => ({ id: r.id, label: r.label, priceCents: r.price_cents, state: r.state }));
    },

    async hold(customer, seatIds, holdMs, maxSeats) {
      // Cheap exit for the many who ask for taken seats; the transaction below stays the only judge.
      const taken = await pool.query(
        `SELECT 1 FROM seats WHERE id = ANY($1) AND (order_id IS NOT NULL OR (held_by <> $2 AND hold_until > clock_timestamp())) LIMIT 1`,
        [seatIds, customer],
      );
      if (taken.rowCount) return { ok: false, reason: 'unavailable' };
      return tx(async (c) => {
        // One buyer's requests run one after the other, so the limit below cannot be beaten by parallel requests.
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [customer]);
        const mine = await c.query(
          `SELECT count(*)::int AS n FROM seats WHERE (sold_to = $1 OR (held_by = $1 AND hold_until > clock_timestamp())) AND id <> ALL($2)`,
          [customer, seatIds],
        );
        if (mine.rows[0].n + seatIds.length > maxSeats) return [{ ok: false, reason: 'limit' }, false];
        await lockSeats(c, seatIds);
        // The one conditional update: free, or hold expired, or already mine -> held by me.
        const won = await c.query(
          `UPDATE seats SET held_by = $1, hold_until = clock_timestamp() + make_interval(secs => $3::float8 / 1000)
           WHERE id = ANY($2) AND order_id IS NULL AND (held_by IS NULL OR held_by = $1 OR hold_until <= clock_timestamp())
           RETURNING (extract(epoch FROM hold_until) * 1000)::float8 AS until`,
          [customer, seatIds, holdMs],
        );
        if (won.rowCount !== seatIds.length) return [{ ok: false, reason: 'unavailable' }, false];
        return [{ ok: true, holdUntil: Math.floor(Math.min(...won.rows.map((r) => r.until))) }, true];
      });
    },

    async extendHold(customer, seatIds, ms) {
      const { rowCount } = await pool.query(
        `UPDATE seats SET hold_until = GREATEST(hold_until, clock_timestamp() + make_interval(secs => $3::float8 / 1000))
         WHERE id = ANY($2) AND held_by = $1 AND order_id IS NULL AND hold_until > clock_timestamp()`,
        [customer, seatIds, ms],
      );
      return rowCount === seatIds.length;
    },

    async releaseHold(customer, seatIds) {
      await pool.query('UPDATE seats SET held_by = NULL, hold_until = NULL WHERE id = ANY($2) AND held_by = $1 AND order_id IS NULL', [customer, seatIds]);
    },

    async beginOrder(customer, key, seatIds) {
      await pool.query(
        `INSERT INTO orders (id, customer, idem_key, seat_ids, amount_cents, status)
         SELECT gen_random_uuid(), $1, $2, $3::int[], sum(price_cents), 'pending' FROM seats WHERE id = ANY($3)
         ON CONFLICT (customer, idem_key) DO NOTHING`,
        [customer, key, seatIds],
      );
      const { rows } = await pool.query('SELECT * FROM orders WHERE customer = $1 AND idem_key = $2', [customer, key]);
      return toOrder(rows[0]);
    },

    async settle(order, paymentRef) {
      const markLost = () => pool.query("UPDATE orders SET status = 'refund_pending', payment_ref = $2 WHERE id = $1 AND status = 'pending'", [order.id, paymentRef]);
      try {
        return await tx(async (c): Promise<['paid' | 'lost', boolean]> => {
          // The order row is the gate: a parallel try of the same order waits here and then sees 'paid'.
          const { rows } = await c.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
          if (rows[0].status === 'paid') return ['paid', true];
          if (rows[0].status !== 'pending') return ['lost', true];
          await lockSeats(c, order.seatIds);
          // No time check on purpose: money has been taken, and a seat that is still ours is ours,
          // even if the hold ran out meanwhile and nobody else has taken it.
          const sold = await c.query(
            `UPDATE seats SET order_id = $1, sold_to = $2, held_by = NULL, hold_until = NULL
             WHERE id = ANY($3) AND held_by = $2 AND order_id IS NULL`,
            [order.id, order.customer, order.seatIds],
          );
          if (sold.rowCount !== order.seatIds.length) return ['lost', false];
          await c.query('INSERT INTO order_items (order_id, seat_id) SELECT $1, unnest($2::int[])', [order.id, order.seatIds]);
          await c.query("UPDATE orders SET status = 'paid', payment_ref = $2 WHERE id = $1", [order.id, paymentRef]);
          return ['paid', true];
        }).then(async (result) => {
          if (result === 'lost') await markLost();
          return result;
        });
      } catch (error) {
        if ((error as { code?: string }).code !== '23505') throw error; // a seat already in another order item
        await markLost();
        return 'lost';
      }
    },

    async transition(orderId, from, to) {
      const { rowCount } = await pool.query('UPDATE orders SET status = $3 WHERE id = $1 AND status = $2', [orderId, from, to]);
      return rowCount === 1;
    },
  };

  return {
    db,
    query: (sql: string, params: unknown[]) => pool.query(sql, params),
    ledgerQuery: (sql: string, params: unknown[]) => ledger.query(sql, params),
    /** Numbers for the load test: what was sold, and whether the money matches. */
    async summary() {
      const { rows } = await pool.query(`SELECT
        (SELECT count(*)::int FROM seats) AS seats,
        (SELECT count(*)::int FROM seats WHERE order_id IS NOT NULL) AS sold,
        (SELECT count(*)::int FROM seats WHERE order_id IS NULL AND held_by IS NOT NULL AND hold_until > clock_timestamp()) AS held,
        (SELECT count(*)::int FROM order_items) AS order_items,
        (SELECT count(DISTINCT seat_id)::int FROM order_items) AS distinct_items,
        (SELECT count(*)::int FROM orders WHERE status = 'paid') AS paid_orders,
        (SELECT count(*)::int FROM orders WHERE status NOT IN ('paid', 'pending')) AS other_orders,
        (SELECT coalesce(sum(amount_cents), 0)::int FROM charges WHERE NOT refunded) AS charged_cents,
        (SELECT coalesce(sum(price_cents), 0)::int FROM seats WHERE order_id IS NOT NULL) AS sold_cents,
        (SELECT count(*)::int FROM charges) AS charges,
        (SELECT count(*)::int FROM charges WHERE refunded) AS refunds`);
      return rows[0];
    },
    ping: () => pool.query('SELECT 1'),
    close: () => Promise.all([pool.end(), ledger.end()]),
  };
}
