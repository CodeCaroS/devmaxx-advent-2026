import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMatcher, type MatcherConfig } from '../src/matcher.ts';
import { fakeClaims, fakeClock, fakeGeo, fakeRides } from './fakes.ts';

const config: MatcherConfig = { radiiM: [500, 1000, 5000], offerMs: 10_000, retryMs: 1000, leaseMs: 5000, requestTtlMs: 60_000, candidates: 10 };
const BERLIN = { lat: 52.52, lon: 13.405 };
const north = (m: number) => BERLIN.lat + m / 111_195; // a point m metres north of the rider

function setup() {
  const clock = fakeClock();
  const geo = fakeGeo(clock);
  const claims = fakeClaims(clock);
  const rides = fakeRides(clock);
  const matcher = createMatcher({ rides, geo, claims, config, now: clock.now });
  const driver = (id: string, metres: number) => geo.ping(id, north(metres), BERLIN.lon, clock.now());
  const request = (riderId = 'rider') => rides.create(crypto.randomUUID(), riderId, BERLIN.lat, BERLIN.lon);
  return { clock, geo, claims, rides, matcher, driver, request };
}

test('the nearest driver gets the offer; the claim is held for him', async () => {
  const { driver, request, matcher, rides, claims } = setup();
  await driver('far', 900);
  await driver('near', 100);
  const ride = await request();
  await matcher.tick();
  const offered = (await rides.get(ride.id))!;
  assert.equal(offered.status, 'offered');
  assert.equal(offered.offeredDriver, 'near');
  assert.equal(await claims.holder('near'), ride.id);
});

test('the radius expands until somebody is found', async () => {
  const { driver, request, matcher, rides } = setup();
  await driver('d', 3000); // outside 500 m and 1000 m, inside 5000 m
  const ride = await request();
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, 'd');
});

test('a driver gets one offer at a time: the second ride waits', async () => {
  const { driver, request, matcher, rides } = setup();
  await driver('only', 100);
  const a = await request();
  const b = await request();
  await Promise.all([matcher.tick(), matcher.tick()]);
  const statuses = [(await rides.get(a.id))!.status, (await rides.get(b.id))!.status].sort();
  assert.deepEqual(statuses, ['offered', 'requested']);
});

test('timeout: the offer moves on to the next driver, the first is not asked again', async () => {
  const { driver, request, matcher, rides, clock, claims } = setup();
  await driver('first', 100);
  await driver('second', 200);
  const ride = await request();
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, 'first');
  clock.advance(config.offerMs);
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, 'second');
  assert.equal(await claims.holder('first'), null, 'claim of the first released');
  clock.advance(config.offerMs);
  await matcher.tick();
  const after = (await rides.get(ride.id))!;
  assert.equal(after.status, 'requested', 'both drivers used up, nobody is asked twice');
});

test('decline: next driver; declined driver stays out for this ride only', async () => {
  const { driver, request, matcher, rides, claims } = setup();
  await driver('a', 100);
  await driver('b', 200);
  const one = await request();
  await matcher.tick();
  assert.equal(typeof (await rides.decline(one.id, 'a')), 'object');
  await claims.release('a', one.id); // what the HTTP handler does after a decline
  await matcher.tick();
  assert.equal((await rides.get(one.id))!.offeredDriver, 'b');
  const two = await request('other');
  await rides.decline(one.id, 'b');
  await matcher.tick();
  assert.equal((await rides.get(two.id))!.offeredDriver, 'a', 'a is free for another ride');
});

test('cancel during an open offer: the claim is free for the next ride', async () => {
  const { driver, request, matcher, rides, claims } = setup();
  await driver('d', 100);
  const ride = await request();
  await matcher.tick();
  const change = await rides.move(ride.id, 'cancel', undefined, 'rider');
  assert.equal(typeof change, 'object');
  await claims.release('d', ride.id);
  const next = await request('next');
  await matcher.tick();
  assert.equal((await rides.get(next.id))!.offeredDriver, 'd');
  assert.equal(await rides.accept(ride.id, 'd'), 'conflict', 'a cancelled ride cannot be accepted');
});

test('a claim is released only by its owner', async () => {
  const { claims } = setup();
  assert.ok(await claims.claim('d', 'ride-1', 1000));
  assert.equal(await claims.claim('d', 'ride-2', 1000), false);
  await claims.release('d', 'ride-2');
  assert.equal(await claims.holder('d'), 'ride-1');
});

test('busy drivers are skipped, stale drivers are never offered', async () => {
  const { driver, request, matcher, rides, clock } = setup();
  await driver('busy', 50);
  await driver('stale', 80);
  const first = await request();
  await matcher.tick();
  assert.equal(typeof (await rides.accept(first.id, 'busy')), 'object');
  clock.advance(16_000); // 'stale' and 'busy' stopped pinging
  await driver('fresh', 300);
  await driver('busy', 50);
  const second = await request();
  await matcher.tick();
  assert.equal((await rides.get(second.id))!.offeredDriver, 'fresh');
});

test('a replica that dies mid-ride: the lease runs out and another one continues', async () => {
  const { driver, request, matcher, rides, clock } = setup();
  const ride = await request();
  const lost = await rides.claimDue(10, config.leaseMs); // replica A takes the ride and dies
  assert.equal(lost.length, 1);
  assert.equal(await matcher.tick(), 0, 'replica B: not due yet');
  await driver('d', 100);
  clock.advance(config.leaseMs);
  assert.equal(await matcher.tick(), 1);
  assert.equal((await rides.get(ride.id))!.status, 'offered');
});

test('no driver at all: retries, then gives up as cancelled', async () => {
  const { request, matcher, rides, clock } = setup();
  const ride = await request();
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.status, 'requested');
  clock.advance(config.requestTtlMs + 1);
  await matcher.tick();
  const done = (await rides.get(ride.id))!;
  assert.equal(done.status, 'cancelled');
  assert.equal(done.cancelReason, 'no_driver');
});

test('Redis down: the ride stays requested and is retried after the lease', async () => {
  const { driver, request, matcher, rides, geo, clock } = setup();
  await driver('d', 100);
  const ride = await request();
  geo.down = true;
  const log = console.error;
  console.error = () => {};
  await matcher.tick();
  console.error = log;
  assert.equal(matcher.stats.errors, 1);
  assert.equal((await rides.get(ride.id))!.status, 'requested');
  geo.down = false;
  clock.advance(config.leaseMs);
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.status, 'offered');
});

test('rush hour: the ten nearest drivers all have a ride, the free one behind them gets the offer', async () => {
  const { driver, request, matcher, rides } = setup();
  for (let i = 0; i < 25; i++) {
    await driver(`busy-${i}`, 50 + i);
    const ride = await request(`r${i}`);
    await matcher.tick();
    assert.equal(typeof (await rides.accept(ride.id, `busy-${i}`)), 'object');
  }
  await driver('free', 300);
  const ride = await request();
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, 'free');
});

test('ten drivers with an open offer of another ride do not hide the free one either', async () => {
  const { driver, request, matcher, rides, claims } = setup();
  for (let i = 0; i < 12; i++) {
    await driver(`asked-${i}`, 50 + i);
    await claims.claim(`asked-${i}`, 'another-ride', 10_000);
  }
  await driver('free', 700);
  const ride = await request();
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, 'free');
});
