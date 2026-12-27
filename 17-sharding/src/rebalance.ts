import { planMoves, type Move } from './buckets.ts';
import type { Cluster } from './cluster.ts';
import { lockBucket } from './orders.ts';
import type { Database } from './pg.ts';

const COLUMNS = 'bucket, id, customer_id, total_cents, status, created_at';

async function put(target: Database, rows: any[]) {
  if (!rows.length) return;
  // Dates travel as text: a JS date has milliseconds only and would cut the microseconds off.
  await target.query(
    `INSERT INTO orders (${COLUMNS}) SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::int[], $5::text[], $6::timestamptz[])
     ON CONFLICT (bucket, id) DO UPDATE SET status = EXCLUDED.status, total_cents = EXCLUDED.total_cents`,
    ['bucket', 'id', 'customer_id', 'total_cents', 'status', 'created_at'].map((c) => rows.map((r) => r[c])),
  );
}
const SELECT = `SELECT bucket, id, customer_id, total_cents, status, created_at::text FROM orders`;

/**
 * Moves one bucket while it is in use. The order of the steps guarantees that at no moment two shards own the bucket:
 * copy, freeze, copy the rest, change the directory, give it up here, only then activate it there.
 * Every step may be repeated, so a crash is repaired by running the move again.
 */
export async function moveBucket(cluster: Cluster, { bucket, source, target }: Move, { pageSize = 1000, onStep = async (_step: string) => {} } = {}) {
  const from = cluster.shards.get(source)!;
  const to = cluster.shards.get(target)!;
  await cluster.directory.query('INSERT INTO moves VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [bucket, source, target]);
  let frozenMs = 0;
  /** Waits for running writes. Every later one sees the new state. */
  const setState = (state: string) =>
    from.tx(async (query) => {
      await query(lockBucket(bucket, 'exclusive'));
      await query('UPDATE buckets SET state = $2 WHERE bucket = $1', [bucket, state]);
    });

  const owned = (await from.query('SELECT 1 FROM buckets WHERE bucket = $1', [bucket])).rowCount;
  if (owned) {
    // Start over with an empty target: a half copy from an earlier try may hold outdated rows.
    await to.query(`INSERT INTO buckets VALUES ($1, 'incoming') ON CONFLICT DO NOTHING`, [bucket]);
    await to.query('DELETE FROM orders WHERE bucket = $1', [bucket]);
    await setState('copying'); // from now on every write is noted in "changes"
    await onStep('copying');
    for (let after = ''; ; ) {
      const { rows } = await from.query(`${SELECT} WHERE bucket = $1 AND id > $2 ORDER BY id LIMIT $3`, [bucket, after, pageSize]);
      await put(to, rows);
      if (rows.length < pageSize) break;
      after = rows.at(-1).id;
    }
    const copyChanges = async () => {
      const { rows } = await from.query('DELETE FROM changes WHERE bucket = $1 RETURNING id', [bucket]);
      if (rows.length) await put(to, (await from.query(`${SELECT} WHERE bucket = $1 AND id = ANY($2)`, [bucket, rows.map((r) => r.id)])).rows);
      return rows.length;
    };
    // Shrink the rest first, so that the freeze is short.
    for (let round = 0; round < 10 && (await copyChanges()) > 50; round++);
    await onStep('caught up');
    const frozenAt = performance.now();
    await setState('frozen');
    await onStep('frozen');
    try {
      await copyChanges();
      const check = async (db: Database) => (await db.query(`SELECT count(*) || ' ' || coalesce(sum(hashtextextended(id || status || total_cents, 0)), 0) AS sum FROM orders WHERE bucket = $1`, [bucket])).rows[0].sum;
      const [a, b] = await Promise.all([check(from), check(to)]);
      if (a !== b) throw new Error(`Bucket ${bucket}: copy differs (${a} / ${b}), left on ${source}`);
    } catch (error) {
      // Nothing is handed over yet, so writing may go on here. A bucket must not stay frozen because a check took too long.
      await from.query(`UPDATE buckets SET state = 'active' WHERE bucket = $1 AND state = 'frozen'`, [bucket]);
      throw error;
    }
    await cluster.directory.query('UPDATE buckets SET shard = $2 WHERE bucket = $1', [bucket, target]);
    await onStep('directory');
    await from.query('DELETE FROM buckets WHERE bucket = $1', [bucket]);
    await onStep('given up');
    await to.query(`UPDATE buckets SET state = 'active' WHERE bucket = $1`, [bucket]);
    frozenMs = performance.now() - frozenAt;
  } else {
    // An earlier try got past the point of no return: only the end is missing.
    await to.query(`UPDATE buckets SET state = 'active' WHERE bucket = $1`, [bucket]);
  }
  await onStep('active');
  await from.query('DELETE FROM orders WHERE bucket = $1', [bucket]);
  await cluster.directory.query('DELETE FROM moves WHERE bucket = $1', [bucket]);
  return frozenMs;
}

/** Spreads all buckets over the active shards. One run at a time; unfinished moves of a crashed run go first. */
export async function rebalance(cluster: Cluster, active: string[], onMove: (move: Move, frozenMs: number) => void = () => {}) {
  for (const name of active) if (!cluster.shards.has(name)) throw new Error(`Unknown shard ${name}`);
  await cluster.directory.tx(async (query) => {
    if (!(await query(`SELECT pg_try_advisory_xact_lock(hashtext('rebalance')) AS ok`)).rows[0].ok) throw new Error('Another rebalance is running');
    for (const move of await cluster.unfinished()) onMove(move, await moveBucket(cluster, move));
    for (const move of planMoves(await cluster.owners(), active)) onMove(move, await moveBucket(cluster, move));
  });
}
