import { randomUUID } from 'node:crypto';
import { connectLeaseStore, connectShard } from './db.ts';
import { createIdSource } from './lease.ts';
import { createMessages } from './messages.ts';
import { createApp, drain } from './server.ts';
import { systemClock } from './snowflake.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const ttlMs = Number(process.env.LEASE_TTL_MS ?? 15_000);
const safetyMs = Number(process.env.LEASE_SAFETY_MS ?? 3_000);
const shardUrls = (process.env.SHARD_URLS ?? 'postgres://ids:ids@localhost:5432/ids').split(',');

const leases = await connectLeaseStore(process.env.COORD_URL ?? shardUrls[0]);
const shards = await Promise.all(shardUrls.map(connectShard));
const ids = createIdSource({ store: leases, clock: systemClock, owner: `${process.env.HOSTNAME ?? 'local'}-${randomUUID()}`, ttlMs, safetyMs });
const messages = createMessages({ shards, ids });

// The lease is renewed three times per lifetime, so two renewals in a row can fail without losing it.
let stopping = false;
let timer: NodeJS.Timeout;
let running = Promise.resolve();
async function tick() {
  let failed = false;
  try {
    const result = await ids.tick();
    if (result !== 'renewed') console.log(`Lease ${result}, worker ${ids.worker}`);
  } catch (error) {
    failed = true;
    console.error('Lease tick failed:', (error as Error).message);
  }
  if (!stopping) timer = setTimeout(() => (running = tick()), failed || ids.worker === null ? 1000 : ttlMs / 3);
}
await tick();

const server = createApp({ messages, ids }).listen(port, host, () => console.log(`IDs and messages on port ${port}`));

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  await running; // a tick still in flight must not take a number after the release
  await drain(server, 3000);
  // Giving the number back with the first free millisecond lets a restart reuse it at once.
  await ids.release().catch((error) => console.error('Release failed, the lease will expire:', error.message));
  await Promise.all(shards.map((s) => s.close()));
  await leases.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
