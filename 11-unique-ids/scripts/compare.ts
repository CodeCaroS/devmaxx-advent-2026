// UUIDv4 against UUIDv7 against Snowflake: size, order, generation cost, and in real Postgres insert time and index size.
// Usage: npm run compare -- [rows]   (needs SHARD_URLS or DATABASE_URL; uses a schema of its own and drops it)
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createGenerator, EPOCH_MS } from '../src/snowflake.ts';
import { createUuidV7 } from '../src/uuid.ts';

const rows = Number(process.argv[2] ?? 1_000_000);
const BATCH = 10_000;
const url = process.env.DATABASE_URL ?? process.env.SHARD_URLS?.split(',')[0];

// A clock that moves one ms per 4096 IDs measures what an ID costs, not how long a loop waits for the next ms.
function makers() {
  let ms = EPOCH_MS + 1_000_000;
  let calls = 0;
  const tick = () => (++calls % 4096 === 0 ? ++ms : ms);
  const snowflake = createGenerator({ clock: { now: tick }, worker: 1 });
  const uuid7 = createUuidV7({ now: () => Math.floor(tick()) });
  return [
    { name: 'UUIDv4', type: 'uuid', bytes: 16, make: () => randomUUID() },
    { name: 'UUIDv7', type: 'uuid', bytes: 16, make: () => uuid7() },
    { name: 'Snowflake', type: 'bigint', bytes: 8, make: () => snowflake.next().toString() },
  ];
}

console.log(`Generation and order (200,000 IDs each, one process, one core):`);
for (const kind of makers()) {
  const ids: string[] = [];
  const t0 = performance.now();
  for (let i = 0; i < 200_000; i++) ids.push(kind.make());
  const ms = performance.now() - t0;
  let ascending = 0;
  for (let i = 1; i < ids.length; i++) if (kind.type === 'uuid' ? ids[i] > ids[i - 1] : BigInt(ids[i]) > BigInt(ids[i - 1])) ascending++;
  console.log(`  ${kind.name.padEnd(9)} ${kind.bytes} bytes, ${Math.round(200_000 / ms * 1000).toLocaleString('en')} IDs/s, ${((100 * ascending) / (ids.length - 1)).toFixed(1)} % of neighbours ascending`);
}

if (!url) {
  console.log('\nNo DATABASE_URL or SHARD_URLS: skipping the Postgres part.');
  process.exit(0);
}

const client = new pg.Client(url);
await client.connect();
await client.query('DROP SCHEMA IF EXISTS compare CASCADE; CREATE SCHEMA compare');
const stat = await client.query('CREATE EXTENSION IF NOT EXISTS pgstattuple SCHEMA compare').then(() => true, () => false); // for leaf density
const [{ shared_buffers }] = (await client.query('SHOW shared_buffers')).rows;
console.log(`\nPostgres ${(await client.query('SHOW server_version')).rows[0].server_version}, shared_buffers ${shared_buffers}, ${rows.toLocaleString('en')} rows of id + 100 byte text, batches of ${BATCH}:`);
for (const kind of makers()) {
  const table = `compare.t_${kind.name.toLowerCase()}`;
  await client.query(`CREATE TABLE ${table} (id ${kind.type} PRIMARY KEY, payload text NOT NULL)`);
  await client.query('CHECKPOINT').catch(() => {}); // start each run from a quiet disk, needs superuser
  let insertMs = 0;
  for (let done = 0; done < rows; done += BATCH) {
    const ids = Array.from({ length: Math.min(BATCH, rows - done) }, kind.make);
    const t0 = performance.now();
    await client.query(`INSERT INTO ${table} SELECT id, repeat('x', 100) FROM unnest($1::${kind.type}[]) AS id`, [ids]);
    insertMs += performance.now() - t0;
  }
  const { rows: [size] } = await client.query(
    `SELECT pg_relation_size('${table}_pkey') AS index, pg_relation_size('${table}') AS heap,
            ${stat ? `(SELECT avg_leaf_density FROM compare.pgstatindex('${table}_pkey'))` : 'NULL'} AS density`,
  );
  const mb = (n: number | string) => (Number(n) / 1048576).toFixed(1);
  console.log(
    `  ${kind.name.padEnd(9)} insert ${(insertMs / 1000).toFixed(1)} s (${Math.round(rows / insertMs * 1000).toLocaleString('en')} rows/s), ` +
      `index ${mb(size.index)} MB (${(Number(size.index) / rows).toFixed(1)} bytes/row), table ${mb(size.heap)} MB` +
      (size.density ? `, leaf density ${Number(size.density).toFixed(0)} %` : ''),
  );
}
await client.query('DROP SCHEMA compare CASCADE');
await client.end();
