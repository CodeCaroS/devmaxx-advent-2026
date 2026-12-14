import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { createApiDb, createPool, migrate } from '../src/db.ts';
import { createQueue } from '../src/queue.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const { DATABASE_URL } = process.env;

test('with real Postgres', { skip: !DATABASE_URL }, async (t) => {
  // Own schema per run, so reruns and other tests never see old rows.
  const schema = `it_${Date.now()}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  // Eight replicas create the schema at the same time.
  await Promise.all(Array.from({ length: 8 }, () => migrate(pool)));
  const api = createApiDb(pool);
  const queue = createQueue(pool, { perSecond: 100, burst: 50 });
  const settings = { timeZone: 'UTC', quietStart: null, quietEnd: null, optOut: [], marketingCap: 3, deviceToken: 'tok' };
  const note = (key: string, priority: 'urgent' | 'marketing' = 'urgent') => ({ dedupeKey: key, userId: 'u1', category: 'c', priority, title: 't', body: 'b', expiresAt: Date.now() + 3600_000 });
  await api.upsertUser('u1', settings);

  await t.test('50 parallel requests with one dedupe key create one row', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => api.createNotification(note('same-key'), Date.now())));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(new Set(results.map((r) => r.row.id)).size, 1);
  });

  await t.test('parallel claims share the work without overlap (SKIP LOCKED)', async () => {
    for (let i = 0; i < 200; i++) await api.createNotification(note(`claim-${i}`, 'marketing'), Date.now());
    const batches = await Promise.all(Array.from({ length: 10 }, () => queue.claim('marketing', 30, Date.now(), 30_000)));
    const ids = batches.flat().map((j) => j.id);
    assert.equal(ids.length, 200);
    assert.equal(new Set(ids).size, 200, 'no job twice');
    assert.equal((await queue.claim('marketing', 10, Date.now(), 30_000)).length, 0, 'all leased');
  });

  await t.test('lease: a claimed job comes back after the lease, with a higher attempt count', async () => {
    const { row } = await api.createNotification(note('lease'), Date.now());
    const mine = async (at: number) => (await queue.claim('urgent', 100, at, 1000)).filter((j) => j.id === row.id);
    const now = Date.now();
    const [first] = await mine(now);
    assert.equal(first.attempts, 1);
    assert.equal((await mine(now + 500)).length, 0, 'lease still valid');
    const [second] = await mine(now + 1500);
    assert.equal(second.attempts, 2);
    assert.equal(await queue.finish(first, { state: 'sent' }, Date.now()), false, 'the first claim is stale');
    assert.equal(await queue.finish(second, { state: 'sent' }, Date.now()), true);
    assert.equal((await api.notification(row.id as string))!.state, 'sent');
  });

  await t.test('priority: an urgent claim returns urgent jobs only, whatever marketing is queued', async () => {
    const { row } = await api.createNotification(note('urgent-late'), Date.now());
    const claimed = await queue.claim('urgent', 5, Date.now(), 1000);
    assert.ok(claimed.every((j) => j.priority === 'urgent') && claimed.some((j) => j.id === row.id));
  });

  await t.test('token bucket: burst, no overdraft, keep for urgent, refill with time', async () => {
    const t0 = Date.now() + 10 * 60_000; // far ahead of the initial refill so the bucket is full
    assert.equal(await queue.takeTokens(500, 0, t0), 50, 'capped at the burst size');
    assert.equal(await queue.takeTokens(10, 0, t0), 0);
    assert.equal(await queue.takeTokens(10, 0, t0 + 100), 10, '100 ms at 100/s');
    assert.equal(await queue.takeTokens(60, 5, t0 + 600), 45, 'refilled to 50, keep 5');
    assert.equal(await queue.takeTokens(100, 0, t0 + 700), 15, '5 left plus 100 ms of refill');
  });

  await t.test('campaign fan-out in small batches, repeated batches change nothing', async () => {
    for (let i = 0; i < 25; i++) await api.upsertUser(`c${String(i).padStart(2, '0')}`, settings);
    const { row } = await api.createCampaign({ dedupeKey: 'camp', category: 'promo', title: 'T', body: 'B', expiresAt: Date.now() + 3600_000 }, Date.now());
    while ((await queue.fanOut(Date.now(), 7)) > 0);
    const done = (await api.campaign(row.id as string))!;
    assert.equal(done.state, 'done');
    assert.equal((done.notifications as Record<string, number>).pending, 26, '25 users plus u1');
    // A worker that died after the insert but before the cursor moved would repeat a batch: simulate with a reset cursor.
    await pool.query(`UPDATE campaigns SET cursor = '', state = 'running', enqueued = 0 WHERE id = $1`, [row.id]);
    while ((await queue.fanOut(Date.now(), 7)) > 0);
    assert.equal(((await api.campaign(row.id as string))!.notifications as Record<string, number>).pending, 26, 'no second push per user');
  });
});
