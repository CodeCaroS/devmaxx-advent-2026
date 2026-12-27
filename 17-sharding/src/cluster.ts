import { connect, type Database } from './pg.ts';
import { BUCKETS, type Move } from './buckets.ts';

const DIRECTORY = `
  CREATE TABLE IF NOT EXISTS buckets (bucket int PRIMARY KEY, shard text NOT NULL);
  -- Moves that have begun. After a crash the next run finishes them first.
  CREATE TABLE IF NOT EXISTS moves (bucket int PRIMARY KEY, source text NOT NULL, target text NOT NULL);
`;
const SHARD = `
  -- The shard itself knows which buckets it owns. A router with an old map is turned away here, not trusted.
  CREATE TABLE IF NOT EXISTS buckets (
    bucket int PRIMARY KEY,
    state text NOT NULL CHECK (state IN ('active','copying','frozen','incoming'))
  );
  CREATE TABLE IF NOT EXISTS orders (
    bucket int NOT NULL,
    id text NOT NULL,
    customer_id text NOT NULL,
    total_cents int NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (bucket, id)
  );
  CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS orders_recent ON orders (created_at DESC);
  -- While a bucket is copied: which orders changed since.
  CREATE TABLE IF NOT EXISTS changes (bucket int NOT NULL, id text NOT NULL, PRIMARY KEY (bucket, id));
`;

export interface Cluster {
  directory: Database;
  shards: Map<string, Database>;
  owners(): Promise<Map<number, string>>;
  unfinished(): Promise<Move[]>;
  close(): Promise<void>;
}

/** "s0=postgres://...,s1=postgres://..." */
export const parseShards = (text: string) => new Map(text.split(',').map((part) => [part.slice(0, part.indexOf('=')).trim(), part.slice(part.indexOf('=') + 1).trim()] as const));

export async function connectCluster(directoryUrl: string, shardUrls: Map<string, string>, initial: string[], max = 10): Promise<Cluster> {
  const directory = await connect(directoryUrl, DIRECTORY, 5);
  const shards = new Map(await Promise.all([...shardUrls].map(async ([name, url]) => [name, await connect(url, SHARD, max)] as const)));
  const cluster: Cluster = {
    directory,
    shards,
    owners: async () => new Map((await directory.query('SELECT bucket, shard FROM buckets')).rows.map((r) => [r.bucket, r.shard])),
    unfinished: async () => (await directory.query('SELECT bucket, source, target FROM moves ORDER BY bucket')).rows,
    close: async () => void (await Promise.all([directory, ...shards.values()].map((db) => db.close()))),
  };
  // First start only: deal the buckets out. The lock keeps other instances waiting until the shards know it too.
  await directory.tx(async (query) => {
    await query(`SELECT pg_advisory_xact_lock(hashtext('first distribution'))`);
    if ((await query('SELECT 1 FROM buckets LIMIT 1')).rowCount) return;
    const all = Array.from({ length: BUCKETS }, (_, b) => b);
    for (const [i, name] of initial.entries()) {
      const mine = all.filter((b) => b % initial.length === i);
      await shards.get(name)!.query(`INSERT INTO buckets SELECT unnest($1::int[]), 'active' ON CONFLICT DO NOTHING`, [mine]);
      await query('INSERT INTO buckets SELECT unnest($1::int[]), $2', [mine, name]);
    }
  });
  return cluster;
}
