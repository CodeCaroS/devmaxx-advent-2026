import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp } from '../src/server.ts';
import { createShop } from '../src/shop.ts';
import { sign } from '../src/tokens.ts';
import { createWaitingRoom } from '../src/waiting-room.ts';
import { fakeClock, fakePayment, fakeQueueStore, fakeSeatDb } from './helpers.ts';

const SECRET = 'http-test-secret';

async function start(saleInMs: number) {
  const clock = fakeClock();
  const store = fakeQueueStore();
  const seatDb = fakeSeatDb(clock);
  const pay = fakePayment();
  const saleStart = clock.now + saleInMs;
  const room = createWaitingRoom({
    store, secret: SECRET, clock, random: Math.random, saleStart, ratePerSec: 100, maxActive: 50, sessionMs: 600_000, staleMs: 60_000, ticketMs: 3_600_000,
  });
  const shop = createShop({
    db: seatDb.db, payment: pay.payment, clock, saleStart, seatCount: 10, maxSeats: 2, holdMs: 300_000, payExtendMs: 60_000, payTimeoutMs: 1000, mapTtlMs: 1000,
  });
  const server = createApp({
    room, shop, clock, ping: async () => {}, summary: async () => ({}),
    info: { name: 'test', saleStart, seatCount: 10, maxSeats: 2, holdMs: 300_000 },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, opts: { token?: string; body?: unknown; key?: string; raw?: string; type?: string } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.key ? { 'idempotency-key': opts.key } : {}),
        ...(opts.body !== undefined || opts.raw !== undefined ? { 'content-type': opts.type ?? 'application/json' } : {}),
      },
      body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  /** Joins and polls until admitted (the clock moves 100 ms per poll; the rate is 100 per second). */
  const admit = async () => {
    const joined = await call('POST', '/api/queue/join');
    let status = joined.body;
    for (let i = 0; i < 20 && status.state !== 'admitted'; i++) {
      clock.tick(100);
      status = (await call('GET', '/api/queue/status', { token: joined.body.ticket })).body;
    }
    return { ticket: joined.body.ticket as string, token: status.admission as string };
  };
  return { call, admit, clock, store, pay, seatDb, close: () => server.close() };
}

test('before the start: the event says so, nobody is admitted, a signed admission still cannot buy', async (t) => {
  const s = await start(60_000);
  t.after(s.close);
  assert.equal((await s.call('GET', '/api/event')).body.open, false);
  const joined = await s.call('POST', '/api/queue/join');
  assert.equal(joined.status, 201);
  s.clock.tick(30_000);
  assert.equal((await s.call('GET', '/api/queue/status', { token: joined.body.ticket })).body.state, 'waiting');
  const forged = sign({ t: 'a', v: 'early-bird', exp: s.clock.now + 600_000 }, SECRET); // as if admitted by mistake
  const hold = await s.call('POST', '/api/holds', { token: forged, body: { seatIds: [1] } });
  assert.equal(hold.status, 403);
  assert.equal(hold.body.opensInMs, 30_000);
});

test('queue tokens: no token, forged token, a ticket used as admission, and an unknown visitor', async (t) => {
  const s = await start(0);
  t.after(s.close);
  const { ticket } = await s.admit();
  assert.equal((await s.call('GET', '/api/queue/status')).status, 401);
  assert.equal((await s.call('GET', '/api/queue/status', { token: 'a.b' })).status, 401);
  assert.equal((await s.call('GET', '/api/queue/status', { token: sign({ t: 'q', v: 'x', exp: s.clock.now + 1000 }, SECRET) })).status, 410);
  assert.equal((await s.call('POST', '/api/holds', { body: { seatIds: [1] } })).status, 401);
  assert.equal((await s.call('POST', '/api/holds', { token: ticket, body: { seatIds: [1] } })).status, 401);
  assert.equal((await s.call('POST', '/api/holds', { token: sign({ t: 'a', v: 'x', exp: s.clock.now + 1000 }, 'wrong-secret'), body: { seatIds: [1] } })).status, 401);
});

test('a whole purchase over HTTP, and the retry of it', async (t) => {
  const s = await start(0);
  t.after(s.close);
  const { token } = await s.admit();
  const seats = await s.call('GET', '/api/seats');
  assert.equal(seats.body.free, 10);
  assert.match(seats.headers.get('cache-control')!, /max-age=1/);

  assert.equal((await s.call('POST', '/api/holds', { token, body: { seatIds: [3, 4] } })).status, 200);
  assert.equal((await s.call('POST', '/api/holds', { token, body: { seatIds: [5] } })).body.error, 'seat_limit');
  const bought = await s.call('POST', '/api/orders', { token, key: 'order-key-1', body: { seatIds: [3, 4] } });
  assert.equal(bought.status, 200);
  assert.equal(bought.body.status, 'paid');
  const again = await s.call('POST', '/api/orders', { token, key: 'order-key-1', body: { seatIds: [3, 4] } });
  assert.deepEqual(again.body, bought.body);
  assert.equal(s.pay.charges.size, 1);
  // The second visitor finds the seats gone.
  const other = await s.admit();
  assert.equal((await s.call('POST', '/api/holds', { token: other.token, body: { seatIds: [4] } })).body.error, 'seat_unavailable');
});

test('input errors: key, content type, JSON, size, unknown route', async (t) => {
  const s = await start(0);
  t.after(s.close);
  const { token } = await s.admit();
  await s.call('POST', '/api/holds', { token, body: { seatIds: [1] } });
  assert.equal((await s.call('POST', '/api/orders', { token, body: { seatIds: [1] } })).body.error, 'idempotency_key_required');
  assert.equal((await s.call('POST', '/api/orders', { token, key: 'bad key!', body: { seatIds: [1] } })).status, 400);
  assert.equal((await s.call('POST', '/api/holds', { token, raw: '{"seatIds":[1]}', type: 'text/plain' })).status, 400);
  assert.equal((await s.call('POST', '/api/holds', { token, raw: '{nope' })).status, 400);
  assert.equal((await s.call('POST', '/api/holds', { token, raw: '[1]' })).status, 400);
  assert.equal((await s.call('POST', '/api/holds', { token, raw: JSON.stringify({ seatIds: [1], pad: 'x'.repeat(5000) }) })).status, 413);
  assert.equal((await s.call('GET', '/nothing')).status, 404);
});

test('Redis down: no new visitor gets in (503), the admitted one still holds and buys', async (t) => {
  const s = await start(0);
  t.after(s.close);
  const { token } = await s.admit();
  s.store.down = true;
  const join = await s.call('POST', '/api/queue/join');
  assert.equal(join.status, 503);
  assert.equal(join.headers.get('retry-after'), '1');
  assert.equal((await s.call('POST', '/api/holds', { token, body: { seatIds: [7] } })).status, 200);
  const order = await s.call('POST', '/api/orders', { token, key: 'order-key-2', body: { seatIds: [7] } });
  assert.equal(order.status, 200, 'a paid order must not fail because freeing the slot in Redis fails');
  assert.equal((await s.call('GET', '/healthz')).status, 200, 'the replica stays healthy: buying works');
});

test('leaving frees the admission; the token alone proves who may leave', async (t) => {
  const s = await start(0);
  t.after(s.close);
  const { ticket, token } = await s.admit();
  assert.equal((await s.call('POST', '/api/queue/leave')).status, 401);
  assert.equal((await s.call('POST', '/api/queue/leave', { token })).status, 200);
  assert.equal((await s.call('GET', '/api/queue/status', { token: ticket })).status, 410, 'neither queued nor admitted any more');
  s.store.down = true;
  assert.equal((await s.call('POST', '/api/queue/leave', { token })).status, 503, 'Redis away: told so, not a crash');
});
