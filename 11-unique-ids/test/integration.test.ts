import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { connectLeaseStore, connectShard } from '../src/db.ts';
import { createIdSource } from '../src/lease.ts';
import { createMessages } from '../src/messages.ts';
import { createGenerator, MAX_ID, systemClock } from '../src/snowflake.ts';
import { leaseStoreContract } from './store-contract.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const { COORD_URL, SHARD_URLS } = process.env;
const shardUrls = SHARD_URLS?.split(',') ?? [];

/** A fresh schema per test, so tables really are created in parallel and runs do not see each other. */
async function freshSchema(t: { after(fn: () => Promise<void>): void }, url: string) {
  const schema = `t_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client(url);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  return scoped.href;
}

test('lease table in real Postgres follows the store rules', { skip: !COORD_URL }, async (t) => {
  const url = await freshSchema(t, COORD_URL!);
  // Eight replicas create the table at once.
  const stores = await Promise.all(Array.from({ length: 8 }, () => connectLeaseStore(url)));
  t.after(() => Promise.all(stores.map((s) => s.close())).then(() => undefined));
  await leaseStoreContract(t, stores[0], (ms) => sleep(ms), 4000);
});

test('with real Postgres: two sources never get the same worker number, IDs fit bigint and keep their digits', { skip: !COORD_URL || shardUrls.length < 2 }, async (t) => {
  const coordUrl = await freshSchema(t, COORD_URL!);
  const shardScoped = await Promise.all(shardUrls.map((u) => freshSchema(t, u)));
  const coord = await connectLeaseStore(coordUrl);
  const shards = await Promise.all(shardScoped.map(connectShard));
  t.after(async () => {
    await coord.close();
    await Promise.all(shards.map((s) => s.close()));
  });
  const sources = Array.from({ length: 5 }, (_, i) => createIdSource({ store: coord, clock: systemClock, owner: `replica-${i}` }));
  await Promise.all(sources.map((s) => s.tick()));
  assert.equal(new Set(sources.map((s) => s.worker)).size, 5);

  const writers = sources.map((ids) => createMessages({ shards, ids }));
  const all = await Promise.all(Array.from({ length: 200 }, (_, i) => writers[i % 5].post('room', `user${i % 7}`, `m${i}`)));
  assert.equal(new Set(all.map((m) => m.id)).size, 200);
  const merged = await writers[0].page('room', 100, null);
  assert.equal(merged.messages.length, 100);
  const second = await writers[1].page('room', 100, BigInt(merged.next!));
  assert.deepEqual([...merged.messages, ...second.messages].map((m) => m.id), all.map((m) => m.id).sort((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1)));

  // The largest possible ID is a valid bigint, and both shards hold part of the channel.
  const check = new pg.Client(shardScoped[0]);
  await check.connect();
  t.after(() => check.end());
  const { rows: big } = await check.query('SELECT $1::bigint::text AS id', [MAX_ID.toString()]);
  assert.equal(big[0].id, MAX_ID.toString());
  const { rows: counts } = await check.query('SELECT count(*)::int AS n FROM messages');
  assert.ok(counts[0].n > 0 && counts[0].n < 200, `shard 0 holds ${counts[0].n} of 200`);
});

test('the collision a lease prevents shows up as a primary key error in Postgres', { skip: shardUrls.length < 1 }, async (t) => {
  const url = await freshSchema(t, shardUrls[0]);
  const shard = await connectShard(url);
  t.after(() => shard.close());
  const clock = { now: () => Date.now() };
  const [a, b] = [createGenerator({ clock, worker: 7 }), createGenerator({ clock, worker: 7 })]; // same number by configuration
  const id = a.next().toString();
  assert.equal(id, b.next().toString());
  await shard.insert({ id, channel: 'c', author: 'a', body: 'one' });
  await assert.rejects(shard.insert({ id, channel: 'c', author: 'b', body: 'two' }), /duplicate key/);
});
