import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIdSource, type LeaseStore } from '../src/lease.ts';
import { createGenerator, decode, IdError } from '../src/snowflake.ts';
import { fakeClock, memoryLeaseStore } from './fakes.ts';
import { leaseStoreContract } from './store-contract.ts';

const refuses = (code: string) => (error: unknown) => error instanceof IdError && error.code === code;
const TTL = 15_000;
const SAFETY = 3_000;

/** A shared "database" with its own clock, and processes that each have their own clock. */
function world() {
  const db = fakeClock();
  const store = memoryLeaseStore(db.now);
  const clocks = [db];
  const start = (owner: string, wrap: (s: LeaseStore) => LeaseStore = (s) => s) => {
    const clock = fakeClock();
    clock.wall = db.wall; // a process started later sees the same time as the database
    clocks.push(clock);
    return { clock, src: createIdSource({ store: wrap(store), clock, owner, ttlMs: TTL, safetyMs: SAFETY }) };
  };
  return { db, store, start, advance: (ms: number) => clocks.forEach((c) => c.advance(ms)) };
}
/** Occupies every other worker number, so a test can watch exactly one. */
async function occupyOthers(store: LeaseStore) {
  for (let i = 0; i < 1023; i++) await store.acquire(`filler${i}`, 10 ** 9, 0);
}

test('the store rules hold for the in-memory model (the same rules run against Postgres in the integration test)', async (t) => {
  const db = fakeClock();
  await leaseStoreContract(t, memoryLeaseStore(db.now), async (ms) => db.advance(ms), TTL);
});

test('with the lease, two processes never share a worker number and never meet', async () => {
  const w = world();
  const a = w.start('a');
  const b = w.start('b');
  await Promise.all([a.src.tick(), b.src.tick()]);
  assert.notEqual(a.src.worker, b.src.worker);
  const seen = new Set<bigint>();
  for (let i = 0; i < 30_000; i++) {
    if (i % 2000 === 0) w.advance(1);
    for (const id of [a.src.next(), b.src.next()]) assert.ok(!seen.has(id) && seen.add(id));
  }
});

test('a process that cannot renew stops generating before the lease can expire for others', async () => {
  const w = world();
  const a = w.start('a', (s) => ({ ...s, renew: async () => { throw new Error('database unreachable'); } }));
  assert.equal(await a.src.tick(), 'acquired');
  const worker = a.src.worker!;
  await occupyOthers(w.store);
  const b = w.start('b');
  let lastGenerated = -1;
  let takenAt = -1;
  for (let t = 0; t <= TTL + 2000; t += 5) {
    await assert.rejects(a.src.tick(), /unreachable/); // keeps trying, keeps failing
    try {
      a.src.next();
      lastGenerated = t;
    } catch (error) {
      assert.ok(refuses('LEASE_EXPIRED')(error));
    }
    if (takenAt < 0 && (await b.src.tick()) === 'acquired') takenAt = t;
    w.advance(5);
  }
  assert.equal(b.src.worker, worker); // the very same number, later
  assert.ok(lastGenerated >= 0 && lastGenerated < takenAt, `${lastGenerated} < ${takenAt}`);
  assert.ok(takenAt - lastGenerated >= SAFETY - 5, `margin ${takenAt - lastGenerated} ms`);
});

test('a paused process or a stepped clock does not extend the lease: monotonic and wall deadline both count', async () => {
  const w = world();
  const paused = w.start('paused');
  await paused.src.tick();
  paused.clock.stepWall(TTL - SAFETY + 1); // process frozen: the wall clock moved, the monotonic clock stood still
  assert.throws(() => paused.src.next(), refuses('LEASE_EXPIRED'));

  const stepped = w.start('stepped');
  await stepped.src.tick();
  stepped.clock.monoMs += TTL - SAFETY + 1; // wall clock was set back meanwhile, monotonic time went on
  stepped.clock.stepWall(-60_000);
  assert.throws(() => stepped.src.next(), refuses('LEASE_EXPIRED'));
});

test('a new holder of the number never reuses timestamps of a crashed one, even with a clock that is behind', async () => {
  const w = world();
  const old = w.start('old');
  await old.src.tick();
  const worker = old.src.worker!;
  w.advance(11_000); // still inside the safe window
  const lastOld = old.src.next(); // the old process dies right after this, without a release
  await occupyOthers(w.store);
  w.advance(4_000); // lease over in the database
  const fresh = w.start('fresh');
  fresh.clock.stepWall(-4_000); // its clock shows the same ms as the dead process used
  assert.equal(await fresh.src.tick(), 'acquired');
  assert.equal(fresh.src.worker, worker);
  // Without the floor from the lease table the first ID would be identical:
  assert.equal(createGenerator({ clock: fresh.clock, worker }).next(), lastOld);
  assert.throws(() => fresh.src.next(), refuses('CLOCK_BACKWARDS'));
  fresh.clock.advance(4_000); // its clock reaches the end of the old lease
  assert.ok(fresh.src.next() > lastOld);
});

test('graceful release: the next holder may start at once, after the last used millisecond', async () => {
  const w = world();
  const first = w.start('first');
  await first.src.tick();
  const worker = first.src.worker!;
  const last = [first.src.next(), first.src.next()].at(-1)!;
  await first.src.release();
  assert.throws(() => first.src.next(), refuses('NO_LEASE'));
  await occupyOthers(w.store);
  const second = w.start('second');
  assert.equal(await second.src.tick(), 'acquired');
  assert.equal(second.src.worker, worker);
  const next = second.src.next();
  assert.ok(next > last);
  assert.equal(decode(next).timestamp, decode(last).timestamp + 1);
});

test('when someone else took the number, the old holder stops at once and gets another one', async () => {
  const w = world();
  const a = w.start('a');
  await a.src.tick();
  const worker = a.src.worker!;
  w.db.advance(TTL + 1); // the database lease ran out while "a" was cut off (only the database clock moved)
  await occupyOthers(w.store);
  const b = w.start('b');
  assert.equal(await b.src.tick(), 'acquired');
  assert.equal(b.src.worker, worker);
  assert.equal(await a.src.tick(), 'lost');
  assert.throws(() => a.src.next(), refuses('NO_LEASE'));
  assert.equal(await a.src.tick(), 'full'); // everything is taken, so it keeps asking
});

test('a failed renewal keeps the lease until the deadline, a later success extends it', async () => {
  const w = world();
  let down = false;
  const a = w.start('a', (s) => ({ ...s, renew: (...args) => (down ? Promise.reject(new Error('down')) : s.renew(...args)) }));
  await a.src.tick();
  w.advance(5_000);
  down = true;
  await assert.rejects(a.src.tick());
  assert.doesNotThrow(() => a.src.next());
  w.advance(5_000);
  down = false;
  assert.equal(await a.src.tick(), 'renewed');
  w.advance(9_000); // 19 s after the start: only valid because of the renewal
  assert.doesNotThrow(() => a.src.next());
});
