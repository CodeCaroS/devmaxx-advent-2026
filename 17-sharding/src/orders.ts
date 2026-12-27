import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { bucketOf, bucketOfOrder } from './buckets.ts';
import type { Cluster } from './cluster.ts';
import type { Database, Query } from './pg.ts';

export interface Order {
  id: string;
  customerId: string;
  totalCents: number;
  status: string;
  createdAt: string;
}
/** Two orders in the same millisecond on different shards: the id decides, so the list is the same every time. */
export const newestFirst = (a: Order, b: Order) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : -1);
const JSON_ORDER = `json_build_object('id', id, 'customerId', customer_id, 'totalCents', total_cents, 'status', status, 'createdAt', created_at)`;
const RETURNING = `RETURNING ${JSON_ORDER} AS o`;

/** Lasts until the end of the transaction. These locks queue up fairly: whoever comes after a waiting move waits behind it. */
export const lockBucket = (bucket: number, mode: 'shared' | 'exclusive') => `SELECT pg_advisory_xact_lock${mode === 'shared' ? '_shared' : ''}(17, ${Number(bucket)})`;

/** Sends every query to the shard that owns the data. waitMs: how long to sit out the last moment of a move. */
export function createOrders(cluster: Cluster, waitMs = 3000) {
  let owners = new Map<number, string>();
  const refresh = async () => void (owners = await cluster.owners());

  /** Runs work on the owner of the bucket. null means "not mine": learn the new owner and try there. */
  async function onOwner<T>(bucket: number, work: (shard: Database) => Promise<{ value: T } | null>): Promise<T> {
    for (const end = Date.now() + waitMs; ; ) {
      const shard = cluster.shards.get(owners.get(bucket) ?? '');
      const result = shard && (await work(shard));
      if (result) return result.value;
      if (Date.now() > end) throw new Error(`Bucket ${bucket} is not available`);
      await refresh();
      await sleep(5 + Math.random() * 20);
    }
  }

  const write = <T>(bucket: number, change: (query: Query) => Promise<{ value: T; changedId?: string }>) =>
    onOwner(bucket, (shard) =>
      shard.tx(async (query) => {
        // The shared lock lasts until commit. A move that wants to freeze the bucket waits for it, so no write slips past the copy.
        // Two statements in one trip: the state has to be read after the lock is there. Not FOR SHARE on the row: new
        // readers may always join such a lock, and in a busy bucket the move would wait forever.
        const [, found] = (await query(`${lockBucket(bucket, 'shared')}; SELECT state FROM buckets WHERE bucket = ${Number(bucket)}`)) as unknown as { rows: { state: string }[] }[];
        const state = found.rows[0]?.state;
        if (state !== 'active' && state !== 'copying') return null;
        const result = await change(query);
        // DO UPDATE, not DO NOTHING: it locks a note that exists already. Otherwise the move could take the note and
        // copy the row just before this change is committed, and nobody would know about the change any more.
        if (state === 'copying' && result.changedId) await query('INSERT INTO changes VALUES ($1, $2) ON CONFLICT (bucket, id) DO UPDATE SET id = EXCLUDED.id', [bucket, result.changedId]);
        return { value: result.value };
      }),
    );

  /** State and rows come from one statement, thus from one moment. A frozen bucket may still be read: its data is complete. */
  const read = (bucket: number, sql: string, params: unknown[]) =>
    onOwner(bucket, async (shard) => {
      const { rows } = await shard.query(
        `SELECT (SELECT state FROM buckets WHERE bucket = $1) AS state, (SELECT coalesce(json_agg(${JSON_ORDER}), '[]') FROM (${sql}) x) AS found`,
        [bucket, ...params],
      );
      return ['active', 'copying', 'frozen'].includes(rows[0].state) ? { value: rows[0].found as Order[] } : null;
    });

  return {
    refresh,
    async create(customerId: string, totalCents: number): Promise<Order> {
      const bucket = bucketOf(customerId);
      const id = `${bucket}-${randomUUID()}`;
      return write(bucket, async (query) => {
        const { rows } = await query(`INSERT INTO orders VALUES ($1, $2, $3, $4, 'open', now()) ${RETURNING}`, [bucket, id, customerId, totalCents]);
        return { value: rows[0].o, changedId: id };
      });
    },
    async setStatus(id: string, status: string): Promise<Order | null> {
      const bucket = bucketOfOrder(id);
      return write(bucket, async (query) => {
        const { rows } = await query(`UPDATE orders SET status = $3 WHERE bucket = $1 AND id = $2 ${RETURNING}`, [bucket, id, status]);
        return { value: rows[0]?.o ?? null, changedId: rows[0] && id };
      });
    },
    get: async (id: string): Promise<Order | null> => (await read(bucketOfOrder(id), 'SELECT * FROM orders WHERE bucket = $1 AND id = $2', [id]))[0] ?? null,
    /** The common question, answered by one shard. */
    byCustomer: (customerId: string, limit: number) =>
      read(bucketOf(customerId), 'SELECT * FROM orders WHERE bucket = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT $3', [customerId, limit]),
    /** The expensive question: every shard has to answer, and the slowest one sets the pace. */
    async recent(limit: number): Promise<Order[]> {
      const parts = await Promise.all(
        [...cluster.shards.values()].map((shard) =>
          // Rows of a bucket that is still arriving, or already gone, belong to the other shard: skipped here.
          shard.query(`SELECT ${JSON_ORDER} AS o FROM orders WHERE bucket IN (SELECT bucket FROM buckets WHERE state <> 'incoming') ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $1`, [limit]),
        ),
      );
      return parts.flatMap((p) => p.rows.map((r) => r.o as Order)).sort(newestFirst).slice(0, limit);
    },
    async distribution() {
      return Promise.all(
        [...cluster.shards].map(async ([shard, db]) => {
          const { rows } = await db.query(`SELECT (SELECT count(*)::int FROM buckets WHERE state <> 'incoming') AS buckets, (SELECT count(*)::int FROM orders) AS orders`);
          return { shard, ...(rows[0] as { buckets: number; orders: number }) };
        }),
      );
    },
  };
}
export type Orders = ReturnType<typeof createOrders>;
