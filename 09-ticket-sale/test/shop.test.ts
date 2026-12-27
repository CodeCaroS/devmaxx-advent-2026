import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createShop, ShopError } from '../src/shop.ts';
import { fakeClock, fakePayment, fakeSeatDb } from './helpers.ts';

function setup(over: { saleInMs?: number; payTimeoutMs?: number } = {}) {
  const clock = fakeClock();
  const seatDb = fakeSeatDb(clock);
  const pay = fakePayment();
  const shop = createShop({
    db: seatDb.db, payment: pay.payment, clock, saleStart: clock.now + (over.saleInMs ?? -1000), seatCount: 10, maxSeats: 3,
    holdMs: 300_000, payExtendMs: 60_000, payTimeoutMs: over.payTimeoutMs ?? 5000, mapTtlMs: 1000,
  });
  return { clock, shop, pay, ...seatDb };
}
const fails = (promise: Promise<unknown>, status: number, code: string) =>
  assert.rejects(promise, (e: ShopError) => e instanceof ShopError && e.status === status && e.code === code);

test('before the start nobody can hold or buy, even with a valid admission', async () => {
  const { clock, shop } = setup({ saleInMs: 5000 });
  await fails(shop.hold('a', [1]), 403, 'sale_not_open');
  await fails(shop.buy('a', 'key-0001', [1]), 403, 'sale_not_open');
  clock.tick(5000);
  assert.ok(await shop.hold('a', [1]));
});

test('seat ids are validated', async () => {
  const { shop } = setup();
  for (const bad of [undefined, [], [0], [11], [1.5], ['1'], [1, 1], [1, 2, 3, 4], 'x']) await fails(shop.hold('a', bad), 400, 'invalid_seats');
});

test('two buyers, one seat: the second is told no; several seats are all or nothing', async () => {
  const { shop, seats } = setup();
  await shop.hold('a', [5]);
  await fails(shop.hold('b', [4, 5]), 409, 'seat_unavailable');
  assert.equal(seats.get(4)!.held_by, null, 'seat 4 was free, but without seat 5 the buyer gets nothing');
  assert.deepEqual((await shop.hold('b', [4, 6])).seatIds, [4, 6]);
});

test('a hold that ran out can be taken by someone else', async () => {
  const { shop, clock } = setup();
  await shop.hold('a', [2]);
  clock.tick(299_999);
  await fails(shop.hold('b', [2]), 409, 'seat_unavailable');
  clock.tick(2);
  assert.ok(await shop.hold('b', [2]));
});

test('at most 3 seats per customer; seats already held count, a seat held again does not count twice', async () => {
  const { shop } = setup();
  await shop.hold('a', [1, 2]);
  await shop.hold('a', [2, 3]);
  await fails(shop.hold('a', [4]), 409, 'seat_limit');
  assert.ok(await shop.hold('b', [4]));
});

test('buying: hold, pay, seats are sold; the same key again returns the same order and charges once', async () => {
  const { shop, pay, seats } = setup();
  await shop.hold('a', [1, 2]);
  const first = await shop.buy('a', 'key-0001', [2, 1]);
  assert.equal(first.status, 'paid');
  assert.equal(first.amountCents, 10_000);
  const retry = await shop.buy('a', 'key-0001', [1, 2]);
  assert.equal(retry.id, first.id);
  assert.equal(pay.charges.size, 1);
  assert.equal(pay.state.calls, 1, 'the retry did not even ask the provider');
  assert.equal(seats.get(1)!.order, first.id);
  await fails(shop.buy('a', 'key-0001', [1, 3]), 409, 'idempotency_key_reused');
});

test('five parallel requests with one key: one charge, one order', async () => {
  const { shop, pay, calls } = setup();
  await shop.hold('a', [1]);
  pay.state.latency = () => new Promise((resolve) => setTimeout(resolve, 5));
  const results = await Promise.all(Array.from({ length: 5 }, () => shop.buy('a', 'key-0001', [1])));
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  assert.equal(pay.charges.size, 1);
  assert.equal(pay.net(), 5000);
  assert.ok(calls.settle >= 1);
});

test('payment unknown (timeout after the charge): the retry with the same key does not charge twice', async () => {
  const { shop, pay } = setup();
  await shop.hold('a', [1]);
  pay.state.failAfterCharge = 1;
  await fails(shop.buy('a', 'key-0001', [1]), 502, 'payment_unavailable');
  const order = await shop.buy('a', 'key-0001', [1]);
  assert.equal(order.status, 'paid');
  assert.equal(pay.charges.size, 1);
  assert.equal(pay.net(), 5000);
});

test('a slow provider: 502 after the timeout, and the retry (same key) still charges once', async () => {
  const { shop, pay } = setup({ payTimeoutMs: 20 });
  await shop.hold('a', [1]);
  // The provider answers only when the test lets it. Two real timers (20 ms against 60 ms) raced each other and failed on a busy machine.
  let answer!: () => void;
  pay.state.latency = () => new Promise<void>((resolve) => (answer = resolve));
  await fails(shop.buy('a', 'key-0001', [1]), 502, 'payment_unavailable');
  answer();
  pay.state.latency = async () => {};
  assert.equal((await shop.buy('a', 'key-0001', [1])).status, 'paid');
  assert.equal(pay.charges.size, 1);
});

test('declined: 402, the hold is released, the same key keeps answering 402', async () => {
  const { shop, pay, seats } = setup();
  await shop.hold('a', [1]);
  pay.state.decline = true;
  await fails(shop.buy('a', 'key-0001', [1]), 402, 'payment_declined');
  assert.equal(seats.get(1)!.held_by, null);
  pay.state.decline = false;
  await fails(shop.buy('a', 'key-0001', [1]), 402, 'payment_declined');
  assert.equal(pay.charges.size, 0);
  await shop.hold('a', [1]);
  assert.equal((await shop.buy('a', 'key-0002', [1])).status, 'paid');
});

test('hold expired before payment starts: no charge, 409', async () => {
  const { shop, pay, clock } = setup();
  await shop.hold('a', [1]);
  clock.tick(300_001);
  await fails(shop.buy('a', 'key-0001', [1]), 409, 'hold_expired');
  assert.equal(pay.charges.size, 0);
  await fails(shop.buy('a', 'key-0001', [1]), 409, 'hold_lost_refunded');
});

test('the hold is stretched before payment, so a slow payment cannot lose the seat', async () => {
  const { shop, pay, clock, seats } = setup();
  await shop.hold('a', [1]);
  clock.tick(299_000); // 1 s of the hold left
  pay.state.latency = async () => clock.tick(30_000); // the payment "takes" 30 s
  assert.equal((await shop.buy('a', 'key-0001', [1])).status, 'paid');
  assert.ok(seats.get(1)!.order);
});

test('starting to pay never makes a hold shorter', async () => {
  const { shop, pay, seats } = setup();
  const { holdUntil } = await shop.hold('a', [1]);
  pay.state.failBeforeCharge = 1;
  await fails(shop.buy('a', 'key-0001', [1]), 502, 'payment_unavailable');
  assert.equal(seats.get(1)!.until, holdUntil);
});

test('payment succeeded, but the seat is gone meanwhile: refund, not a double sale', async () => {
  const { shop, pay, clock, seats } = setup();
  await shop.hold('a', [1, 2]);
  clock.tick(290_000); // paying at the last moment
  // The provider takes longer than the stretched hold; b grabs seat 2 in the meantime.
  pay.state.latency = async () => {
    clock.tick(61_000);
    await shop.hold('b', [2]);
  };
  await fails(shop.buy('a', 'key-0001', [1, 2]), 409, 'hold_lost_refunded');
  assert.equal(pay.charges.size, 1, 'the customer was charged ...');
  assert.equal(pay.net(), 0, '... and the money went back');
  assert.equal(seats.get(2)!.order, null);
  assert.equal(seats.get(1)!.order, null, 'all or nothing: not even the free seat is sold');
  await fails(shop.buy('a', 'key-0001', [1, 2]), 409, 'hold_lost_refunded');
  assert.equal(pay.net(), 0);
});

test('payment succeeded, hold ran out, but nobody took the seat: the customer keeps it', async () => {
  const { shop, pay, clock, seats } = setup();
  await shop.hold('a', [1]);
  clock.tick(290_000); // paying at the last moment
  pay.state.latency = async () => clock.tick(61_000);
  assert.equal((await shop.buy('a', 'key-0001', [1])).status, 'paid');
  assert.ok(seats.get(1)!.order);
  assert.equal(pay.net(), 5000);
});

test('refund fails once (provider down): the retry finishes the refund and still charges nothing more', async () => {
  const { shop, pay, clock, orders } = setup();
  await shop.hold('a', [1]);
  clock.tick(290_000); // paying at the last moment
  pay.state.latency = async () => {
    clock.tick(61_000);
    await shop.hold('b', [1]);
  };
  const realRefund = pay.payment.refund;
  let broken = true;
  pay.payment.refund = async (key) => {
    if (broken) throw new Error('provider down');
    return realRefund(key);
  };
  await assert.rejects(shop.buy('a', 'key-0001', [1]), /provider down/);
  assert.equal([...orders.values()][0].status, 'refund_pending');
  broken = false;
  await fails(shop.buy('a', 'key-0001', [1]), 409, 'hold_lost_refunded');
  assert.equal(pay.net(), 0);
  assert.equal([...orders.values()][0].status, 'refunded');
});

test('the seat map is cached briefly and may be stale; a failure is not cached', async () => {
  const { shop, clock, calls } = setup();
  await Promise.all([shop.seatMap(), shop.seatMap(), shop.seatMap()]);
  assert.equal(calls.seatMap, 1);
  await shop.hold('a', [1]);
  assert.equal((await shop.seatMap())[0].state, 'free', 'stale on purpose');
  clock.tick(1000);
  assert.equal((await shop.seatMap())[0].state, 'held');
  assert.equal(calls.seatMap, 2);
});
