import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createBreaker } from '../src/breaker.ts';
import { createCashier } from '../src/cashier.ts';
import { loop } from '../src/http.ts';
import { createPayments } from '../src/payments.ts';
import { connect } from '../src/pg.ts';
import { createProvider } from '../src/provider.ts';
import { createApp } from '../src/server.ts';
import { createShop, SCHEMA } from '../src/shop.ts';
import { freshSchema, serve, sleep, until } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };

async function start(t: TestContext, stock = 100, maxWaiting = 1000) {
  const stops: (() => Promise<unknown>)[] = [];
  t.after(() => Promise.all(stops.map((stop) => stop()))); // first, while the tables still exist
  const db = await connect(await freshSchema(t), SCHEMA);
  t.after(() => db.close());
  const shop = createShop(db);
  await shop.putProduct({ sku: 'sled', name: 'Sled', priceCents: 4900, stock });
  const call = await serve(t, createApp(shop, { maxWaiting }));
  const provider = createProvider({ delayMs: 5, failRate: 0 });
  const { base } = await serve(t, provider.server);
  const order = (key: string, over: object = {}) => call('POST', '/orders', { sku: 'sled', quantity: 1, card: 'tok_visa', ...over }, { 'idempotency-key': key });
  const cashier = (over: { holdMs?: number; timeoutMs?: number } = {}) => createCashier(shop, createPayments(base, over.timeoutMs ?? 100), { concurrency: 10, breaker: createBreaker({ openMs: 100 }), ...over });
  const work = (over = {}) => {
    const c = cashier(over);
    const running = loop('Test', 10, () => c.step());
    stops.push(async () => (await running.stop(), await c.idle()));
    return c;
  };
  // Tests do not wait for the pause between attempts.
  const hurry = () => db.query(`UPDATE orders SET next_at = now() WHERE status = 'reserved'`);
  const stockLeft = async () => (await shop.products())[0].stock as number;
  return { db, shop, call, provider, order, cashier, work, hurry, stockLeft };
}

test('200 customers, 100 sleds: exactly 100 orders, stock ends at 0', options, async (t) => {
  const { order, stockLeft, work, provider, shop } = await start(t);
  const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => order(`customer-${i}`)));
  assert.equal(answers.filter((a) => a.status === 202).length, 100);
  assert.equal(answers.filter((a) => a.status === 409).length, 100);
  assert.equal(await stockLeft(), 0);
  work();
  await until(async () => (await shop.stats()).orders.paid === 100);
  assert.equal(provider.collected(), 490_000);
});

test('the same key again: one order, also in parallel and when sold out by now', options, async (t) => {
  const { order, stockLeft, call } = await start(t, 1);
  const answers = await Promise.all(Array.from({ length: 10 }, () => order('double-click')));
  assert.deepEqual(answers.map((a) => a.status).sort(), [...Array(9).fill(200), 202]);
  assert.equal(new Set(answers.map((a) => a.body.id)).size, 1);
  assert.equal(await stockLeft(), 0);
  assert.equal((await order('double-click', { quantity: 2 })).status, 422);
  assert.equal((await call('GET', `/orders/${answers[0].body.id}`)).body.status, 'reserved');
});

test('declined: the goods go back', options, async (t) => {
  const { order, stockLeft, work, call } = await start(t, 5);
  const { body } = await order('no-money-1', { quantity: 3, card: 'tok_declined' });
  assert.equal(await stockLeft(), 2);
  work();
  await until(async () => (await call('GET', `/orders/${body.id}`)).body.status === 'declined');
  assert.equal(await stockLeft(), 5);
});

test('slow provider: orders are still accepted at once, and nobody pays twice', options, async (t) => {
  const { order, work, provider, shop, hurry } = await start(t);
  provider.mode.delayMs = 400; // the cashier gives up after 100 ms, but the money is taken
  const cashier = work();
  const started = Date.now();
  await Promise.all(Array.from({ length: 50 }, (_, i) => order(`slow-provider-${i}`)));
  assert.ok(Date.now() - started < 2000);
  await until(() => cashier.breaker.open);
  assert.ok(provider.charges.size < 50, 'the breaker keeps most calls away from the provider');
  provider.mode.delayMs = 5;
  await until(async () => (await hurry(), (await shop.stats()).orders.paid === 50));
  assert.equal(provider.collected(), 50 * 4900);
});

test('held too long: untouched and unpaid orders expire, a secretly paid one counts as paid', options, async (t) => {
  const { order, cashier, provider, shop, hurry, stockLeft, call } = await start(t, 10);
  const paid = (await order('secretly-paid')).body;
  provider.mode.delayMs = 400;
  const first = cashier();
  await first.step();
  await first.idle();
  assert.equal((await call('GET', `/orders/${paid.id}`)).body.status, 'reserved');
  provider.mode.failRate = 1;
  const unpaid = (await order('never-charged')).body;
  await first.step();
  await first.idle();
  const untouched = (await order('never-asked-for')).body;
  Object.assign(provider.mode, { delayMs: 5, failRate: 0 });
  await sleep(10);
  await hurry();
  const late = cashier({ holdMs: 1 });
  assert.equal(await late.expire(), false);
  await late.step();
  await late.idle();
  const status = async (o: { id: string }) => (await shop.order(o.id))!.status;
  assert.deepEqual([await status(paid), await status(unpaid), await status(untouched)], ['paid', 'expired', 'expired']);
  assert.equal(await stockLeft(), 9);
  assert.equal(provider.charges.get(unpaid.id)?.status, 'cancelled', 'a late charge would be refused');
});

test('provider down for good: untouched orders expire all the same and give everything back', options, async (t) => {
  const { order, cashier, shop, stockLeft, provider } = await start(t, 10);
  await shop.putProduct({ sku: 'bell', name: 'Bell', priceCents: 100, stock: 10 });
  const open = cashier({ holdMs: 1 });
  for (let i = 0; i < 20; i++) open.breaker.record(false);
  await order('untouched-1', { quantity: 2 });
  await order('untouched-2', { quantity: 3 });
  await order('untouched-3', { sku: 'bell', quantity: 4 });
  await sleep(10);
  assert.equal(await open.step(), false);
  await Promise.all([open.expire(), cashier({ holdMs: 1 }).expire()]);
  assert.deepEqual((await shop.products()).map((p) => p.stock), [10, 10]);
  assert.equal((await shop.stats()).orders.expired, 3);
  assert.equal(await stockLeft(), 10);
  assert.ok(open.breaker.open, 'that says nothing about the provider');
  assert.equal(provider.charges.size, 0);
});

test('a new price or a delivery during the sale does not bring sold goods back', options, async (t) => {
  const { order, call, shop, stockLeft } = await start(t, 10);
  await order('before-the-change', { quantity: 4 });
  const put = (body: object) => call('PUT', '/admin/products/sled', { name: 'Sled', priceCents: 3900, ...body }).then((r) => r.status);
  assert.equal(await put({}), 204);
  assert.equal((await shop.products())[0].priceCents, 3900);
  assert.equal(await stockLeft(), 6);
  assert.equal(await put({ addStock: 5 }), 204);
  assert.equal(await stockLeft(), 11);
  assert.equal(await put({ stock: 3 }), 204, 'counted by hand');
  assert.equal(await stockLeft(), 3);
  assert.equal(await put({ addStock: -1 }), 400);
});

test('a cashier dies in the middle: another one takes over, stock is returned only once', options, async (t) => {
  const { order, shop, work, hurry, stockLeft } = await start(t, 10);
  const { body } = await order('dying-cashier', { card: 'tok_declined' });
  const [due] = await shop.claim(1, 30_000, 60_000); // and nothing more is heard from it
  assert.equal(due.id, body.id);
  assert.deepEqual(await shop.claim(1, 30_000, 60_000), []);
  await hurry();
  work();
  await until(async () => (await shop.order(body.id))!.status === 'declined');
  assert.equal(await shop.finish(body.id, 'expired'), false, 'the dead one wakes up');
  assert.equal(await stockLeft(), 10);
});

test('HTTP: bad input, unknown product, too many at once', options, async (t) => {
  const { order, call } = await start(t, 100, 1);
  assert.equal((await order('short')).status, 400);
  assert.equal((await order('long-enough', { quantity: 6 })).status, 400);
  assert.equal((await order('long-enough', { card: '4111111111111111' })).status, 400);
  assert.equal((await order('long-enough', { sku: 'nope' })).status, 404);
  assert.equal((await call('GET', '/orders/999')).status, 404);
  const statuses = (await Promise.all(Array.from({ length: 20 }, (_, i) => order(`many-at-once-${i}`)))).map((a) => a.status);
  assert.ok(statuses.includes(503) && statuses.includes(202));
});
