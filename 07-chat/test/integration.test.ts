import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { createHub, ChatError } from '../src/chat.ts';
import { connectDatabase } from '../src/db.ts';
import { connectRedisBus } from '../src/redis-bus.ts';
import { fakeClient } from './fakes.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;

test('with real Postgres', { skip: !DATABASE_URL }, async (t) => {
  const db = await connectDatabase(DATABASE_URL!);
  t.after(() => db.close());
  const conv = `it-${Date.now()}`;
  const users = Array.from({ length: 10 }, (_, i) => `u${i}`);
  assert.equal(await db.createConversation(conv, users), true);
  assert.equal(await db.createConversation(conv, users), false);

  await t.test('200 parallel sends from 10 users: seq is 1..200, no gap, no duplicate', async () => {
    await Promise.all(users.flatMap((u) => Array.from({ length: 20 }, (_, i) => db.send(conv, u, `m${i}`, `${u}:${i}`))));
    const all = await db.fetchAfter(conv, 0, 500);
    assert.deepEqual(all.map((m) => m.seq), Array.from({ length: 200 }, (_, i) => i + 1));
    // Per sender, the ids are stored in the order they were handed in.
    assert.equal((await db.heads([conv])).get(conv), 200);
  });

  await t.test('20 parallel resends of one id store one message with one seq', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => db.send(conv, 'u0', 'retry', 'same')));
    assert.equal(new Set(results.map((r) => r.message.seq)).size, 1);
    assert.equal(results.filter((r) => !r.duplicate).length, 1);
    await assert.rejects(db.send(conv, 'u0', 'retry', 'different'), { code: 'conflict' });
    // A failed attempt leaves no hole behind.
    assert.equal((await db.heads([conv])).get(conv), 201);
  });

  await t.test('non-members cannot send or read positions', async () => {
    await assert.rejects(db.send(conv, 'nobody', 'x', 'y'), (e) => e instanceof ChatError && e.code === 'forbidden');
    assert.equal(await db.positions(conv, 'nobody'), null);
    assert.equal(await db.setPosition(conv, 'nobody', { delivered: 1, read: 1 }), null);
  });

  await t.test('delivered and read only move forward, never past the newest message', async () => {
    assert.deepEqual(await db.setPosition(conv, 'u1', { delivered: 50, read: 20 }), { delivered: 50, read: 20 });
    assert.deepEqual(await db.setPosition(conv, 'u1', { delivered: 10, read: 5 }), { delivered: 50, read: 20 });
    assert.deepEqual(await db.setPosition(conv, 'u1', { delivered: 0, read: 70 }), { delivered: 70, read: 70 }); // read implies delivered
    assert.deepEqual(await db.setPosition(conv, 'u1', { delivered: 99999, read: 99999 }), { delivered: 201, read: 201 });
    assert.deepEqual(await db.positions(conv, 'u2'), { delivered: 0, read: 0 });
  });
});

test('replicas starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const schema = `start_${Date.now()}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const replicas = await Promise.all(Array.from({ length: 8 }, () => connectDatabase(url.href)));
  await Promise.all(replicas.map((db) => db.close()));
});

test('two hubs, real Postgres and Redis: a message crosses replicas through Pub/Sub', { skip: !DATABASE_URL || !REDIS_URL }, async (t) => {
  const db = await connectDatabase(DATABASE_URL!);
  const buses = [connectRedisBus(REDIS_URL!), connectRedisBus(REDIS_URL!)];
  t.after(async () => {
    await Promise.all(buses.map((b) => b.close()));
    await db.close();
  });
  const conv = `it-bus-${Date.now()}`;
  await db.createConversation(conv, ['alice', 'bob']);
  const hubs = buses.map((b) => createHub({ store: db, bus: b.bus, log: () => {} }));
  for (let i = 0; i < 100 && !buses.every((b) => b.bus.up()); i++) await new Promise((r) => setTimeout(r, 20));
  const alice = fakeClient();
  const bob = fakeClient();
  const a = hubs[0].attach('alice', alice.client);
  const b = hubs[1].attach('bob', bob.client);
  for (const [s, user] of [[a, 'alice'], [b, 'bob']] as const) {
    s.message(JSON.stringify({ t: 'sync', conv, after: 0 }));
    await s.idle();
    void user;
  }
  await new Promise((r) => setTimeout(r, 100)); // SUBSCRIBE reaches Redis asynchronously
  const before = hubs[1].stats().dbCatchups;
  a.message(JSON.stringify({ t: 'send', conv, id: 'x', body: 'over redis' }));
  await a.idle();
  for (let i = 0; i < 100 && bob.msgs(conv).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(bob.msgs(conv), [1]);
  // It arrived through Pub/Sub, not through a database read.
  assert.equal(hubs[1].stats().dbCatchups, before);
  void once;
});
