import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';
import pg from 'pg';
import { connectDatabase } from '../src/db.ts';
import { createFakePayment } from '../src/payment.ts';
import { connectRedisStore } from '../src/redis-store.ts';
import { createShop, ShopError } from '../src/shop.ts';
import { queueContract } from './queue-contract.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;
const skipDb = !DATABASE_URL;
const skipRedis = !REDIS_URL;

/** A private schema per test, so tests neither see each other's seats nor depend on the volume's old data. */
let counter = 0;
async function freshDb(t: { after(fn: () => Promise<void>): void }, seatCount = 20) {
  const schema = `t${Date.now()}_${counter++}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const database = await connectDatabase(url.href, { seatCount, priceCents: 5000 });
  t.after(async () => {
    await database.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return database;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('60 buyers, one seat: exactly one wins', { skip: skipDb }, async (t) => {
  const { db, summary } = await freshDb(t);
  const results = await Promise.all(Array.from({ length: 60 }, (_, i) => db.hold(`buyer${i}`, [7], 60_000, 4)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.reason === 'unavailable').length, 59);
  assert.equal((await summary()).held, 1);
});

test('overlapping multi-seat holds in opposite order: no deadlock, all or nothing', { skip: skipDb }, async (t) => {
  const { db, query } = await freshDb(t);
  // Seats are asked for in both directions on purpose; the lock order must not depend on the request.
  const wants = Array.from({ length: 120 }, (_, i) => (i % 2 ? [(i % 10) + 2, (i % 10) + 1] : [(i % 10) + 1, (i % 10) + 2]));
  const results = await Promise.all(wants.map((ids, i) => db.hold(`buyer${i}`, ids, 60_000, 4)));
  const { rows } = await query('SELECT id, held_by FROM seats WHERE held_by IS NOT NULL', []);
  const owner = new Map(rows.map((r) => [r.id, r.held_by]));
  results.forEach((r, i) => {
    if (r.ok) wants[i].forEach((id) => assert.equal(owner.get(id), `buyer${i}`, `seat ${id} of the winner buyer${i}`));
    else wants[i].forEach((id) => assert.notEqual(owner.get(id), `buyer${i}`, 'a loser holds nothing'));
  });
  assert.ok(results.filter((r) => r.ok).length <= 5, 'pairs that share a seat cannot both win');
  assert.equal(rows.length, results.filter((r) => r.ok).length * 2);
});

test('the limit per customer holds under 30 parallel requests', { skip: skipDb }, async (t) => {
  const { db, query } = await freshDb(t);
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => db.hold('greedy', [i + 1], 60_000, 4)));
  assert.equal(results.filter((r) => r.ok).length, 4);
  assert.equal(results.filter((r) => !r.ok && r.reason === 'limit').length >= 1, true);
  assert.equal((await query("SELECT count(*)::int AS n FROM seats WHERE held_by = 'greedy'", [])).rows[0].n, 4);
});

test('a hold expires by the database clock and the seat can be taken', { skip: skipDb }, async (t) => {
  const { db } = await freshDb(t);
  assert.equal((await db.hold('a', [3], 300, 4)).ok, true);
  assert.equal((await db.hold('b', [3], 300, 4)).ok, false);
  await sleep(450);
  assert.equal((await db.hold('b', [3], 60_000, 4)).ok, true);
  assert.equal(await db.extendHold('a', [3], 1000), false, 'the old holder cannot extend it any more');
  assert.equal(await db.extendHold('b', [3], 100), true);
  await sleep(200);
  assert.equal((await db.hold('a', [3], 300, 4)).ok, false, 'an extension never shortens a hold');
});

test('the database refuses a seat in two order items, whatever the application does', { skip: skipDb }, async (t) => {
  const { query } = await freshDb(t);
  for (const id of ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']) {
    await query("INSERT INTO orders (id, customer, idem_key, seat_ids, amount_cents, status) VALUES ($1::uuid, 'x', $1::text, '{1}', 5000, 'paid')", [id]);
  }
  await query("INSERT INTO order_items VALUES ('00000000-0000-4000-8000-000000000001', 1)", []);
  await assert.rejects(query("INSERT INTO order_items VALUES ('00000000-0000-4000-8000-000000000002', 1)", []), { code: '23505' });
});

function shopOn(database: Awaited<ReturnType<typeof freshDb>>, over: { paymentMs?: number; payExtendMs?: number; holdMs?: number } = {}) {
  return createShop({
    db: database.db, payment: createFakePayment(database.query, over.paymentMs ?? 20), clock: Date.now, saleStart: 0, seatCount: 20, maxSeats: 4,
    holdMs: over.holdMs ?? 60_000, payExtendMs: over.payExtendMs ?? 60_000, payTimeoutMs: 5000, mapTtlMs: 1000,
  });
}

test('buying with the real database: 5 parallel tries of one order charge once; the money matches the seats', { skip: skipDb }, async (t) => {
  const database = await freshDb(t);
  const shop = shopOn(database);
  await shop.hold('alice', [4, 5]);
  const orders = await Promise.all(Array.from({ length: 5 }, () => shop.buy('alice', 'alice-key-1', [5, 4])));
  assert.equal(new Set(orders.map((o) => o.id)).size, 1);
  const s = await database.summary();
  assert.deepEqual([s.sold, s.order_items, s.paid_orders, s.charges, s.refunds, s.charged_cents, s.sold_cents], [2, 2, 1, 1, 0, 10_000, 10_000]);
});

test('payment succeeded but the hold ran out and someone else took the seat: refund, no double sale', { skip: skipDb }, async (t) => {
  const database = await freshDb(t);
  // The stretched hold (150 ms) is shorter than the payment (400 ms): the hold expires while the customer is paying.
  const shop = shopOn(database, { paymentMs: 400, payExtendMs: 150, holdMs: 100 });
  const bobs = shopOn(database);
  await shop.hold('alice', [1, 2]);
  const buying = shop.buy('alice', 'alice-key-1', [1, 2]);
  await sleep(250);
  assert.ok(await bobs.hold('bob', [2]), 'bob takes seat 2, which looks free');
  await assert.rejects(buying, (e: ShopError) => e.status === 409 && e.code === 'hold_lost_refunded');
  const s = await database.summary();
  assert.deepEqual([s.sold, s.order_items, s.charges, s.refunds, s.charged_cents], [0, 0, 1, 1, 0]);
  const { rows } = await database.query("SELECT status FROM orders WHERE idem_key = 'alice-key-1'", []);
  assert.equal(rows[0].status, 'refunded');
  // Bob keeps his hold and can still buy it.
  assert.equal((await bobs.buy('bob', 'bob-key-0001', [2])).status, 'paid');
});

test('300 buyers for 40 seats through the shop: every seat sold once, money equals seats', { skip: skipDb }, async (t) => {
  const database = await freshDb(t, 40);
  const shop = createShop({
    db: database.db, payment: createFakePayment(database.query, 5), clock: Date.now, saleStart: 0, seatCount: 40, maxSeats: 2, holdMs: 60_000, payExtendMs: 60_000, payTimeoutMs: 5000, mapTtlMs: 1,
  });
  let sold = 0;
  await Promise.all(Array.from({ length: 300 }, async (_, i) => {
    const wanted = [(i % 40) + 1, ((i * 7) % 40) + 1].filter((v, k, a) => a.indexOf(v) === k);
    try {
      await shop.hold(`b${i}`, wanted);
      await shop.buy(`b${i}`, `key-${i}-0000`, wanted);
      sold += wanted.length;
    } catch (error) {
      if (!(error instanceof ShopError)) throw error;
    }
  }));
  const s = await database.summary();
  assert.equal(s.sold, sold);
  assert.equal(s.order_items, s.distinct_items);
  assert.equal(s.charged_cents, s.sold * 5000);
  assert.ok(s.sold > 20 && s.sold <= 40);
});

test('replicas starting at once all create the schema', { skip: skipDb }, async (t) => {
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
  const replicas = await Promise.all(Array.from({ length: 8 }, () => connectDatabase(url.href, { seatCount: 20, priceCents: 5000 })));
  assert.equal((await replicas[0].summary()).seats, 20, 'seeded once, not eight times');
  await Promise.all(replicas.map((r) => r.close()));
});

// The same contract the fake store passes, now against the real Redis script.
let prefixCounter = 0;
const redisClients: { destroy(): void }[] = [];
queueContract(
  'real Redis',
  async () => {
    const { store, client } = connectRedisStore(REDIS_URL!, `t${Date.now()}_${prefixCounter++}:`, 2000);
    if (!client.isReady) await once(client, 'ready');
    redisClients.push(client);
    return store;
  },
  skipRedis,
);

test('Redis: 100 parallel polls never admit more than the maximum', { skip: skipRedis }, async (t) => {
  const { store, client } = connectRedisStore(REDIS_URL!, `t${Date.now()}_cap:`, 2000);
  if (!client.isReady) await once(client, 'ready');
  t.after(() => client.destroy());
  const base = { ratePerSec: 1000, maxActive: 20, sessionMs: 60_000, staleMs: 60_000 };
  const T0 = Date.now();
  for (let i = 0; i < 100; i++) await store.poll({ ...base, visitor: `v${i}`, now: T0, joinScore: String(i), admit: false });
  await store.poll({ ...base, visitor: 'v0', now: T0, joinScore: null, admit: true });
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => store.poll({ ...base, visitor: `v${i}`, now: T0 + 2000, joinScore: null, admit: true })));
  assert.equal(results.filter((r) => r.activeUntil !== null).length, 20);
  assert.deepEqual(results.map((r, i) => (r.activeUntil !== null ? i : -1)).filter((i) => i >= 0), Array.from({ length: 20 }, (_, i) => i), 'the first 20 in line, nobody skipped');
});

after(() => redisClients.forEach((c) => c.destroy()));
