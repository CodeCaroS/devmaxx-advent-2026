import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createMatcher } from '../src/matcher.ts';
import { createApp } from '../src/server.ts';
import { fakeClaims, fakeClock, fakeGeo, fakeRides } from './fakes.ts';

async function start() {
  const clock = fakeClock(Date.now());
  const geo = fakeGeo(clock);
  const claims = fakeClaims(clock);
  const rides = fakeRides(clock);
  const matcher = createMatcher({
    rides, geo, claims, now: clock.now,
    config: { radiiM: [1000], offerMs: 10_000, retryMs: 1000, leaseMs: 5000, requestTtlMs: 60_000, candidates: 10 },
  });
  const server = createApp({ rides, geo, claims, kick: () => {}, stats: () => matcher.stats, now: clock.now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { clock, geo, claims, matcher, call, close: () => server.close() };
}

test('input validation: 400 for bad coordinates, ids, timestamps and bodies', async (t) => {
  const { call, clock, close } = await start();
  t.after(close);
  const ping = (body: unknown) => call('POST', '/drivers/d1/location', body);
  assert.equal((await ping({ lat: 52.5, lon: 13.4, ts: clock.now() })).status, 200);
  assert.equal((await ping({ lat: 85.06, lon: 13.4, ts: clock.now() + 1 })).status, 400, 'beyond the Redis GEO latitude limit');
  assert.equal((await ping({ lat: 0, lon: 181, ts: clock.now() })).status, 400);
  assert.equal((await ping({ lat: '52', lon: 13, ts: clock.now() })).status, 400);
  assert.equal((await ping({ lat: 52, lon: 13 })).status, 400, 'ts missing');
  assert.equal((await ping({ lat: 52, lon: 13, ts: clock.now() + 3_600_000 })).status, 400, 'a timestamp from the future would block later pings');
  assert.equal((await call('POST', '/drivers/bad id/location', { lat: 1, lon: 1, ts: 1 })).status, 400);
  assert.equal((await call('POST', '/rides', { riderId: 'r', lat: 91, lon: 0 })).status, 400);
  assert.equal((await call('GET', '/drivers/nearby?lat=52&lon=13&radius=999999')).status, 400);
  assert.equal((await call('GET', '/drivers/nearby?lon=13')).status, 400);
  assert.equal((await call('GET', '/drivers/nearby?lat=&lon=')).status, 400, 'empty is not 0');
  assert.equal((await call('GET', '/rides/not-a-uuid')).status, 400);
  assert.equal((await call('POST', '/rides', { riderId: 'r', lat: 1, lon: 1, padding: 'x'.repeat(5000) })).status, 400, 'body limit');
});

test('out-of-order pings are ignored, the newest position wins', async (t) => {
  const { call, clock, close } = await start();
  t.after(close);
  const now = clock.now();
  assert.equal((await call('POST', '/drivers/d/location', { lat: 52.5, lon: 13.4, ts: now })).body.applied, true);
  assert.equal((await call('POST', '/drivers/d/location', { lat: 48.1, lon: 11.5, ts: now - 1000 })).body.applied, false);
  const near = await call('GET', '/drivers/nearby?lat=52.5&lon=13.4&radius=500');
  assert.deepEqual(near.body.drivers.map((d: { id: string }) => d.id), ['d']);
});

test('ride lifecycle over HTTP, and 409 for every illegal move', async (t) => {
  const { call, clock, matcher, close } = await start();
  t.after(close);
  await call('POST', '/drivers/d/location', { lat: 52.5, lon: 13.4, ts: clock.now() });
  const { body: ride } = await call('POST', '/rides', { riderId: 'r', lat: 52.5, lon: 13.4 });
  const id = ride.id;
  assert.equal((await call('POST', `/rides/${id}/pickup`, { driverId: 'd' })).status, 409, 'not accepted yet');
  assert.equal((await call('POST', `/rides/${id}/accept`, { driverId: 'd' })).status, 409, 'no offer yet');
  await matcher.tick();
  assert.equal((await call('GET', '/drivers/other/offer')).status, 204);
  const offer = await call('GET', '/drivers/d/offer');
  assert.equal(offer.status, 200);
  assert.equal(offer.body.rideId, id);
  assert.equal((await call('POST', `/rides/${id}/accept`, { driverId: 'other' })).status, 409, 'offered to somebody else');
  assert.equal((await call('POST', `/rides/${id}/accept`, { driverId: 'd' })).body.status, 'accepted');
  assert.equal((await call('POST', `/rides/${id}/accept`, { driverId: 'd' })).status, 409, 'twice');
  assert.equal((await call('POST', `/rides/${id}/complete`, { driverId: 'd' })).status, 409, 'not picked up yet');
  assert.equal((await call('POST', `/rides/${id}/pickup`, { driverId: 'x' })).status, 409, 'not his ride');
  assert.equal((await call('POST', `/rides/${id}/pickup`, { driverId: 'd' })).body.status, 'picked_up');
  assert.equal((await call('POST', `/rides/${id}/cancel`)).status, 409, 'rider is in the car');
  assert.equal((await call('POST', `/rides/${id}/complete`, { driverId: 'd' })).body.status, 'completed');
  assert.equal((await call('POST', `/rides/${id}/cancel`)).status, 409, 'completed is final');
  assert.equal((await call('POST', `/rides/00000000-0000-4000-8000-000000000000/cancel`)).status, 404);
});

test('cancel during an open offer: the driver is free at once', async (t) => {
  const { call, clock, matcher, claims, close } = await start();
  t.after(close);
  await call('POST', '/drivers/d/location', { lat: 52.5, lon: 13.4, ts: clock.now() });
  const { body: ride } = await call('POST', '/rides', { riderId: 'r', lat: 52.5, lon: 13.4 });
  await matcher.tick();
  assert.equal(await claims.holder('d'), ride.id);
  assert.equal((await call('POST', `/rides/${ride.id}/cancel`)).body.status, 'cancelled');
  assert.equal(await claims.holder('d'), null);
  assert.equal((await call('GET', '/drivers/d/offer')).status, 204);
  assert.equal((await call('POST', `/rides/${ride.id}/accept`, { driverId: 'd' })).status, 409);
});

test('Redis down: 503 for pings and search, rides can still be requested', async (t) => {
  const { call, clock, geo, close } = await start();
  t.after(close);
  geo.down = true;
  const log = console.error;
  console.error = () => {};
  t.after(() => void (console.error = log));
  assert.equal((await call('POST', '/drivers/d/location', { lat: 52.5, lon: 13.4, ts: clock.now() })).status, 503);
  assert.equal((await call('GET', '/drivers/nearby?lat=52.5&lon=13.4')).status, 503);
  assert.equal((await call('POST', '/rides', { riderId: 'r', lat: 52.5, lon: 13.4 })).status, 201);
});
