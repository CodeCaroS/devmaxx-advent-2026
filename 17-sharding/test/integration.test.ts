import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bucketOf } from '../src/buckets.ts';
import { connectCluster, parseShards } from '../src/cluster.ts';
import { createOrders, newestFirst } from '../src/orders.ts';
import { moveBucket, rebalance } from '../src/rebalance.ts';
import { createApp } from '../src/server.ts';
import { freshSchema, serve } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`. Without SHARDS all shards are schemas in one database.
const options = { skip: !process.env.DATABASE_URL };
const names = ['s0', 's1', 's2', 's3'];

async function start(t: TestContext) {
  const real = process.env.SHARDS ? parseShards(process.env.SHARDS) : new Map(names.map((n) => [n, process.env.DATABASE_URL!]));
  const urls = new Map<string, string>();
  for (const [name, url] of real) urls.set(name, await freshSchema(t, url));
  const directory = await freshSchema(t);
  const open = () => connectCluster(directory, urls, ['s0', 's1', 's2'], 5);
  const [cluster, other] = await Promise.all([open(), open()]);
  t.after(() => Promise.all([cluster.close(), other.close()]));
  // Two app instances, each with its own idea of who owns what.
  const apps = [createOrders(cluster), createOrders(other)];
  await Promise.all(apps.map((a) => a.refresh()));
  return { cluster, apps };
}

test('orders live on one shard, and each question is answered from the right place', options, async (t) => {
  const { cluster, apps: [orders] } = await start(t);
  const made = [];
  for (let i = 0; i < 60; i++) made.push(await orders.create(`c${i % 20}`, 100 + i));
  assert.equal((await orders.byCustomer('c7', 10)).length, 3);
  assert.deepEqual(await orders.get(made[5].id), made[5]);
  assert.deepEqual((await orders.recent(10)).map((o) => o.id), made.toSorted(newestFirst).slice(0, 10).map((o) => o.id));
  const dist = await orders.distribution();
  assert.equal(dist.reduce((s, d) => s + d.orders, 0), 60);
  assert.equal(dist.find((d) => d.shard === 's3')!.buckets, 0);
  assert.equal([...(await cluster.owners()).values()].filter((s) => s === 's0').length, 86);
});

test('a new shard joins while two instances write: every answered write is there afterwards', options, async (t) => {
  const { cluster, apps } = await start(t);
  const truth = new Map<string, string>();
  let running = true;
  const writers = Array.from({ length: 12 }, async (_, w) => {
    for (let i = 0; running; i++) {
      const orders = apps[(w + i) % 2];
      const order = await orders.create(`w${w}-${i % 40}`, 1 + i);
      truth.set(order.id, 'open');
      await apps[(w + i + 1) % 2].setStatus(order.id, 'packed');
      truth.set(order.id, 'packed');
      assert.equal((await orders.get(order.id))?.status, 'packed', 'reads its own write, whichever instance it asks');
    }
  });
  let moves = 0;
  await rebalance(cluster, names, () => moves++);
  await rebalance(cluster, ['s1', 's2', 's3'], () => moves++);
  running = false;
  await Promise.all(writers);
  assert.equal(moves, 128);
  for (const [id, status] of truth) assert.equal((await apps[0].get(id))?.status, status);
  const dist = await apps[0].distribution();
  assert.equal(dist.reduce((s, d) => s + d.orders, 0), truth.size, 'no order twice, none left behind');
  assert.deepEqual(dist.map((d) => d.orders === 0), [true, false, false, false]);
});

test('orders that change all the time do not stop their bucket from moving', options, async (t) => {
  const { cluster, apps } = await start(t);
  const bucket = bucketOf('alice');
  const hot = await Promise.all([1, 2, 3].map(() => apps[0].create('alice', 1)));
  let running = true;
  const writers = Array.from({ length: 16 }, async (_, w) => {
    for (let i = 0; running; i++) await apps[w % 2].setStatus(hot[i % 3].id, `v${w}-${i}`);
  });
  let source = (await cluster.owners()).get(bucket)!;
  try {
    for (let i = 0; i < 60; i++) {
      const target = source === 's3' ? 's0' : 's3';
      await moveBucket(cluster, { bucket, source, target });
      source = target;
    }
  } finally {
    running = false;
    await Promise.all(writers);
  }
  assert.equal((await apps[0].byCustomer('alice', 10)).length, 3);
});

test('a failed check leaves the bucket writable where it was', options, async (t) => {
  const { cluster, apps: [orders] } = await start(t);
  const bucket = bucketOf('alice');
  const source = (await cluster.owners()).get(bucket)!;
  const order = await orders.create('alice', 500);
  const target = cluster.shards.get('s3')!;
  const damage = async (step: string) => void (step === 'frozen' && (await target.query("UPDATE orders SET status = 'damaged' WHERE bucket = $1", [bucket])));
  await assert.rejects(moveBucket(cluster, { bucket, source, target: 's3' }, { onStep: damage }), /copy differs/);
  assert.equal((await orders.setStatus(order.id, 'packed'))?.status, 'packed');
});

for (const crashAt of ['copying', 'caught up', 'frozen', 'directory', 'given up', 'active']) {
  test(`crash after "${crashAt}": never two owners, and the next run finishes the move`, options, async (t) => {
    const { cluster, apps: [orders] } = await start(t);
    const bucket = bucketOf('alice');
    const source = (await cluster.owners()).get(bucket)!;
    const order = await orders.create('alice', 500);
    await assert.rejects(moveBucket(cluster, { bucket, source, target: 's3' }, { onStep: async (step) => { if (step === crashAt) throw new Error('crash'); } }), /crash/);
    const states = await Promise.all([source, 's3'].map(async (s) => (await cluster.shards.get(s)!.query('SELECT state FROM buckets WHERE bucket = $1', [bucket])).rows[0]?.state));
    assert.ok(states.filter((s) => s === 'active' || s === 'copying').length <= 1, `${states}`);
    if (states[0] === 'copying') await orders.setStatus(order.id, 'packed');
    const expected = states[0] === 'copying' ? 'packed' : 'open';
    assert.equal((await cluster.unfinished()).length, 1);
    await rebalance(cluster, ['s0', 's1', 's2', 's3']);
    assert.equal((await cluster.unfinished()).length, 0);
    assert.equal((await orders.get(order.id))?.status, expected);
    assert.equal((await orders.byCustomer('alice', 10)).length, 1);
  });
}

test('two rebalances at once: the second is refused', options, async (t) => {
  const { cluster } = await start(t);
  const results = await Promise.allSettled([rebalance(cluster, names), rebalance(cluster, names)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
});

test('HTTP: checks and 404', options, async (t) => {
  const { apps: [orders] } = await start(t);
  const call = await serve(t, createApp(orders));
  const { body } = await call('POST', '/orders', { customerId: 'bob', totalCents: 5 });
  assert.equal((await call('POST', `/orders/${body.id}/status`, { status: 'shipped' })).body.status, 'shipped');
  assert.equal((await call('POST', `/orders/${body.id}/status`, { status: 'lost' })).status, 400);
  assert.equal((await call('GET', '/orders/999-00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await call('GET', '/orders/1-00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await call('POST', '/orders', { customerId: 'bob', totalCents: 0.5 })).status, 400);
  assert.equal((await call('GET', '/orders?limit=1000')).status, 400);
});
