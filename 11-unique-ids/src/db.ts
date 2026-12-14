import pg from 'pg';
import type { LeaseStore } from './lease.ts';
import type { Shard } from './messages.ts';

function connect(url: string, schemaSql: string) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // A frozen database must not freeze requests, lease renewal or shutdown: give up after 2 s.
    connectionTimeoutMillis: 1000,
    query_timeout: 2000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // Replicas start at once; one query string is one transaction, so the advisory lock serializes the schema setup.
  return pool.query(`SELECT pg_advisory_xact_lock(hashtext('unique-ids schema'));${schemaSql}`).then(() => pool);
}

/** One database of the message store. IDs arrive as decimal strings, so no precision is lost on the way. */
export async function connectShard(url: string): Promise<Shard & { close(): Promise<void> }> {
  const pool = await connect(
    url,
    `CREATE TABLE IF NOT EXISTS messages (
       id bigint PRIMARY KEY,
       channel text NOT NULL,
       author text NOT NULL,
       body text NOT NULL
     );
     CREATE INDEX IF NOT EXISTS messages_channel_id ON messages (channel, id)`,
  );
  return {
    async insert(m) {
      // The ID is unique by construction. A conflict here would mean two workers share a number.
      await pool.query('INSERT INTO messages (id, channel, author, body) VALUES ($1, $2, $3, $4)', [m.id, m.channel, m.author, m.body]);
    },
    async page(channel, before, limit) {
      const { rows } = await pool.query(
        `SELECT id::text AS id, channel, author, body FROM messages
         WHERE channel = $1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3`,
        [channel, before?.toString() ?? null, limit],
      );
      return rows;
    },
    close: () => pool.end(),
  };
}

export async function connectLeaseStore(url: string): Promise<LeaseStore & { close(): Promise<void> }> {
  const pool = await connect(
    url,
    `CREATE TABLE IF NOT EXISTS worker_leases (
       worker int PRIMARY KEY CHECK (worker BETWEEN 0 AND 1023),
       owner text,
       expires_at timestamptz NOT NULL DEFAULT 'epoch',
       floor_ts bigint NOT NULL DEFAULT 0
     );
     INSERT INTO worker_leases (worker) SELECT generate_series(0, 1023) ON CONFLICT DO NOTHING`,
  );
  // All expiry times use the database clock (clock_timestamp), never a replica's clock.
  const millis = (param: string) => `(${param}::int * interval '1 millisecond')`;
  return {
    async acquire(owner, ttlMs, newFloorTs) {
      // Least recently used first, so a number is reused as late as possible. SKIP LOCKED lets parallel
      // starters pick different rows; a row that changes under us can still yield nothing, so try again.
      for (let attempt = 0; attempt < 3; attempt++) {
        const { rows } = await pool.query(
          `WITH pick AS (
             SELECT worker, floor_ts FROM worker_leases WHERE expires_at <= clock_timestamp()
             ORDER BY expires_at, worker LIMIT 1 FOR UPDATE SKIP LOCKED)
           UPDATE worker_leases l SET owner = $1, expires_at = clock_timestamp() + ${millis('$2')}, floor_ts = GREATEST(l.floor_ts, $3::bigint)
           FROM pick WHERE l.worker = pick.worker RETURNING l.worker, pick.floor_ts::text AS floor_ts`,
          [owner, ttlMs, newFloorTs],
        );
        if (rows[0]) return { worker: rows[0].worker, floorTs: Number(rows[0].floor_ts) };
      }
      return null;
    },
    async renew(worker, owner, ttlMs, newFloorTs) {
      const result = await pool.query(
        `UPDATE worker_leases SET expires_at = clock_timestamp() + ${millis('$3')}, floor_ts = GREATEST(floor_ts, $4::bigint)
         WHERE worker = $1 AND owner = $2`,
        [worker, owner, ttlMs, newFloorTs],
      );
      return result.rowCount === 1;
    },
    async release(worker, owner, floorTs) {
      await pool.query(
        `UPDATE worker_leases SET owner = NULL, expires_at = clock_timestamp(), floor_ts = $3::bigint WHERE worker = $1 AND owner = $2`,
        [worker, owner, floorTs],
      );
    },
    close: () => pool.end(),
  };
}
