import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import { connectDatabase } from '../src/db.ts';
import { cellKey, MAX_LAT, SERVICE_LAT } from '../src/geo.ts';
import { createMatcher, type MatcherConfig } from '../src/matcher.ts';
import { connectRedis } from '../src/redis-geo.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;
const skip = !DATABASE_URL || !REDIS_URL;

const config: MatcherConfig = { radiiM: [500, 2000], offerMs: 10_000, retryMs: 200, leaseMs: 5000, requestTtlMs: 60_000, candidates: 10 };
const tag = randomUUID().slice(0, 8); // driver ids of this run, so nothing collides with older runs

async function open(t: { after(fn: () => unknown): void }, opts: { cellDeg?: number; staleMs?: number; config?: Partial<MatcherConfig> } = {}) {
  const rides = await connectDatabase(DATABASE_URL!);
  const redis = connectRedis(REDIS_URL!, { cellDeg: opts.cellDeg ?? 1, staleMs: opts.staleMs ?? 15_000, timeoutMs: 2000 });
  if (!redis.client.isReady) await once(redis.client, 'ready');
  // Cleanup of the test itself (cancelling its rides) must run before the connections close.
  const cleanups: (() => unknown)[] = [];
  t.after(async () => {
    for (const fn of cleanups) await fn();
    redis.client.destroy();
    await rides.close();
  });
  const matcher = createMatcher({ rides, geo: redis.geo, claims: redis.claims, config: { ...config, ...opts.config } });
  return { rides, ...redis, matcher, cleanup: (fn: () => unknown) => void cleanups.push(fn) };
}

test('geo: newest ping wins, borders and the 180th meridian, stale drivers disappear', { skip }, async (t) => {
  const { geo, client } = await open(t, { staleMs: 400 });
  const id = (n: string) => `${tag}-${n}`;
  const ids = (list: { id: string }[]) => list.map((d) => d.id).sort();
  const now = Date.now();

  await t.test('ordering', async () => {
    assert.equal(await geo.ping(id('o'), 10.0, 20.0, now), true);
    assert.equal(await geo.ping(id('o'), 11.0, 21.0, now - 5), false, 'older');
    assert.equal(await geo.ping(id('o'), 11.0, 21.0, now), false, 'same timestamp: a duplicate');
    assert.deepEqual(ids(await geo.search(10.0, 20.0, 500, 10)), [id('o')]);
    assert.deepEqual(await geo.search(11.0, 21.0, 500, 10), [], 'the ignored ping left no trace');
  });

  await t.test('a driver moving into another cell is removed from the old one', async () => {
    assert.equal(await geo.ping(id('o'), 12.5, 22.5, now + 1), true);
    assert.deepEqual(await geo.search(10.0, 20.0, 500, 10), []);
    assert.equal(await client.zCard(cellKey(10.0, 20.0, 1)), 0, 'empty geo sets do not stay behind');
    assert.deepEqual(ids(await geo.search(12.5, 22.5, 500, 10)), [id('o')]);
  });

  await t.test('many stale drivers in front do not hide a fresh one', async () => {
    for (let i = 0; i < 30; i++) await geo.ping(id(`gone${i}`), 40 + i / 1e6, 40, now);
    await sleep(500);
    await geo.ping(id('here'), 40.001, 40, now);
    assert.deepEqual(ids(await geo.search(40, 40, 500, 2)), [id('here')]);
  });

  await t.test('cell border: found from both sides', async () => {
    const border = 140 - MAX_LAT;
    await geo.ping(id('south'), border - 0.0002, 30, now);
    await geo.ping(id('north'), border + 0.0002, 30, now);
    assert.notEqual(cellKey(border - 0.0002, 30, 1), cellKey(border + 0.0002, 30, 1));
    for (const side of [-0.0003, 0.0003]) {
      const found = await geo.search(border + side, 30, 200, 10);
      assert.deepEqual(ids(found), [id('north'), id('south')]);
    }
  });

  await t.test('180th meridian: east and west of it are neighbours', async () => {
    await geo.ping(id('east'), -20, 179.9995, now);
    await geo.ping(id('west'), -20, -179.9995, now);
    for (const lon of [179.9998, -179.9998]) {
      const found = await geo.search(-20, lon, 300, 10);
      assert.deepEqual(ids(found), [id('east'), id('west')]);
      assert.ok(found.every((d) => d.distanceM < 300));
    }
    assert.equal(await geo.ping(id('exact'), -20, 180, now), true, 'lon 180 is accepted by Redis');
    assert.ok(ids(await geo.search(-20, -179.9999, 300, 10)).includes(id('exact')));
    assert.ok(ids(await geo.search(-20, 180, 300, 10)).includes(id('west')), 'a search centered on 180 works too');
  });

  await t.test('the poles: the service limit works in both directions, beyond the Redis limit Redis refuses', async () => {
    assert.equal(await geo.ping(id('pole'), SERVICE_LAT, 0, now), true);
    assert.ok(ids(await geo.search(SERVICE_LAT - 0.01, 0.1, 5000, 10)).includes(id('pole')));
    assert.equal(await geo.ping(id('south-pole'), -SERVICE_LAT, 90, now), true);
    assert.ok(ids(await geo.search(-SERVICE_LAT + 0.01, 90.1, 5000, 10)).includes(id('south-pole')));
    await assert.rejects(client.geoAdd('probe', { longitude: 0, latitude: 85.06, member: 'x' }), /invalid|ERR/i);
  });

  await t.test('one key for everything finds the same drivers', async () => {
    const one = connectRedis(REDIS_URL!, { cellDeg: 360, staleMs: 400, timeoutMs: 2000 });
    t.after(() => one.client.destroy());
    await once(one.client, 'ready');
    await one.geo.ping(id('single'), 52.5, 13.4, now);
    assert.deepEqual(ids(await one.geo.search(52.5, 13.4, 500, 10)), [id('single')]);
    await one.geo.remove(id('single'));
  });

  await t.test('stale drivers are never offered, and the sweep removes them from the geo set', async () => {
    await geo.ping(id('stale'), 45, 45, now);
    assert.equal((await geo.search(45, 45, 500, 10)).length, 1);
    await sleep(500);
    assert.deepEqual(await geo.search(45, 45, 500, 10), [], 'older than staleMs: filtered even before any sweep');
    assert.equal(await client.zCard(cellKey(45, 45, 1)), 1, 'still in the set');
    assert.ok((await geo.sweep()) >= 1);
    assert.equal(await client.zCard(cellKey(45, 45, 1)), 0);
    assert.equal(await geo.ping(id('stale'), 45, 45, now - 1000), true, 'forgotten after the sweep: no ordering memory beyond staleMs');
  });

  for (const n of ['o', 'south', 'north', 'east', 'west', 'exact', 'pole', 'south-pole', 'stale']) await geo.remove(id(n));
});

test('claims: one owner, expiry, release only by the owner', { skip }, async (t) => {
  const { claims } = await open(t);
  const driver = `${tag}-claim`;
  assert.equal(await claims.claim(driver, 'ride-a', 300), true);
  assert.equal(await claims.claim(driver, 'ride-b', 300), false);
  await claims.release(driver, 'ride-b');
  assert.equal(await claims.holder(driver), 'ride-a');
  await sleep(350);
  assert.equal(await claims.holder(driver), null, 'expired by itself');
  assert.equal(await claims.claim(driver, 'ride-b', 1000), true);
  await claims.release(driver, 'ride-a'); // a late release from the old owner must not free the new claim
  assert.equal(await claims.holder(driver), 'ride-b');
  await claims.release(driver, 'ride-b');
  assert.equal(await claims.holder(driver), null);
});

test('50 riders, 1 driver, 3 replicas matching: exactly one ride is offered, accepted and kept', { skip }, async (t) => {
  const replicas = await Promise.all([open(t), open(t), open(t)]);
  const [a] = replicas;
  const driver = `${tag}-solo`;
  const at = { lat: 30, lon: 100 };
  await a.geo.ping(driver, at.lat, at.lon, Date.now());
  const created = await Promise.all(Array.from({ length: 50 }, (_, i) => a.rides.create(randomUUID(), `rider-${i}`, at.lat, at.lon)));
  a.cleanup(() => Promise.all(created.map((r) => a.rides.move(r.id, 'cancel', undefined, 'test'))));

  // Every replica runs its matching loop at once, a few rounds.
  for (let round = 0; round < 3; round++) await Promise.all(replicas.flatMap((r) => [r.matcher.tick(), r.matcher.tick()]));
  const states = await Promise.all(created.map((r) => a.rides.get(r.id)));
  const offered = states.filter((r) => r!.status === 'offered');
  assert.equal(offered.length, 1, 'one offer for one driver');
  assert.equal(offered[0]!.offeredDriver, driver);

  const results = await Promise.all(created.map((r) => a.rides.accept(r.id, driver)));
  assert.equal(results.filter((r) => typeof r === 'object').length, 1);
  const final = await Promise.all(created.map((r) => a.rides.get(r.id)));
  assert.equal(final.filter((r) => r!.driverId === driver).length, 1);
  assert.equal(final.filter((r) => r!.status === 'accepted').length, 1);
  assert.equal(await a.rides.doubleAssignments(), 0);
});

test('Redis loses its claims: 50 offers to one driver, Postgres still lets exactly one ride through', { skip }, async (t) => {
  const { rides, geo, client, matcher, cleanup } = await open(t);
  const driver = `${tag}-lost`;
  const at = { lat: -30, lon: 120 };
  await geo.ping(driver, at.lat, at.lon, Date.now());
  const created = [];
  for (let i = 0; i < 50; i++) {
    created.push(await rides.create(randomUUID(), `rider-${i}`, at.lat, at.lon));
    await client.del(`offer:${driver}`); // Redis forgot the claim (restart, eviction, expiry)
    await matcher.tick();
  }
  cleanup(() => Promise.all(created.map((r) => rides.move(r.id, 'cancel', undefined, 'test'))));
  const offered = (await Promise.all(created.map((r) => rides.get(r.id)))).filter((r) => r!.status === 'offered');
  assert.equal(offered.length, 50, 'without the claim every ride got the driver');

  const results = await Promise.all(created.map((r) => rides.accept(r.id, driver)));
  assert.equal(results.filter((r) => typeof r === 'object').length, 1, 'one accept wins');
  assert.equal(results.filter((r) => r === 'conflict').length, 49, 'the unique partial index rejects the rest');
  assert.equal(await rides.doubleAssignments(), 0);
  // The loser rides are still offered; after the driver finishes, an accept for the same driver would work again.
  const winner = (results.find((r) => typeof r === 'object') as { ride: { id: string } }).ride.id;
  assert.equal(typeof (await rides.move(winner, 'pickup', driver)), 'object');
  assert.equal(typeof (await rides.move(winner, 'complete', driver)), 'object');
  const next = created.find((r) => r.id !== winner)!;
  assert.equal(typeof (await rides.accept(next.id, driver)), 'object', 'a free driver can accept again');
});

test('offer timeout and decline with real Postgres and Redis', { skip }, async (t) => {
  const { rides, geo, claims, matcher, cleanup } = await open(t, { config: { offerMs: 300 } });
  const at = { lat: -60, lon: -70 };
  const first = `${tag}-first`;
  const second = `${tag}-second`;
  await geo.ping(first, at.lat, at.lon, Date.now());
  await geo.ping(second, at.lat + 0.001, at.lon, Date.now());
  const ride = await rides.create(randomUUID(), 'rider', at.lat, at.lon);
  cleanup(() => rides.move(ride.id, 'cancel', undefined, 'test'));
  await matcher.tick();
  assert.equal((await rides.offerFor(first))?.id, ride.id);
  assert.equal(await rides.offerFor(second), null);
  await sleep(400);
  assert.equal(await rides.accept(ride.id, first), 'conflict', 'too late: the offer ran out');
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.offeredDriver, second);
  assert.equal(await claims.holder(first), null);
  assert.equal(typeof (await rides.decline(ride.id, second)), 'object');
  await claims.release(second, ride.id);
  await matcher.tick();
  assert.equal((await rides.get(ride.id))!.status, 'requested', 'both drivers were asked, nobody is asked twice');
});

test('a replica dies while it holds a ride: another one continues after the lease', { skip }, async (t) => {
  const a = await open(t);
  const b = await open(t, { config: { leaseMs: 300 } });
  const at = { lat: 70, lon: 25 };
  const driver = `${tag}-survivor`;
  await a.geo.ping(driver, at.lat, at.lon, Date.now());
  const ride = await a.rides.create(randomUUID(), 'rider', at.lat, at.lon);
  a.cleanup(() => a.rides.move(ride.id, 'cancel', undefined, 'test'));
  assert.equal((await a.rides.claimDue(10, 300)).some((r) => r.id === ride.id), true); // A takes the ride and is gone
  await b.matcher.tick();
  assert.equal((await b.rides.get(ride.id))!.status, 'requested', 'still leased to the dead replica');
  await sleep(350);
  await b.matcher.tick();
  assert.equal((await b.rides.get(ride.id))!.offeredDriver, driver);
});

test('privacy: finished rides are deleted after the retention period', { skip }, async (t) => {
  const { rides } = await open(t);
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  t.after(() => admin.end());
  const old = await rides.create(randomUUID(), 'rider', 1, 1);
  const open_ = await rides.create(randomUUID(), 'rider', 1, 1);
  await rides.move(old.id, 'cancel', undefined, 'test');
  await rides.move(open_.id, 'cancel', undefined, 'test');
  await admin.query(`UPDATE rides SET updated_at = now() - interval '31 days' WHERE id = $1`, [old.id]);
  assert.ok((await rides.purge(30)) >= 1);
  assert.equal(await rides.get(old.id), null);
  assert.ok(await rides.get(open_.id), 'recent rides stay');
});

test('replicas starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const schema = `start_${Date.now()}`; // a fresh, empty schema: the tables really are created in parallel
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
