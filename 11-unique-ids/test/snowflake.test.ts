import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGenerator, decode, EPOCH_MS, IdError, MAX_ID, MAX_TS, parseId } from '../src/snowflake.ts';
import { fakeClock } from './fakes.ts';

const refuses = (code: string) => (error: unknown) => error instanceof IdError && error.code === code;

test('layout: 41 bits time, 10 bits worker, 12 bits sequence, decoded again', () => {
  const clock = fakeClock(123_456_789);
  const gen = createGenerator({ clock, worker: 5 });
  const [a, b] = [gen.next(), gen.next()];
  assert.deepEqual(decode(a), { timestamp: EPOCH_MS + 123_456_789, iso: new Date(EPOCH_MS + 123_456_789).toISOString(), worker: 5, sequence: 0 });
  assert.equal(decode(b).sequence, 1);
  assert.equal(a, (123_456_789n << 22n) | (5n << 12n));
});

test('the largest ID is 2^63-1: positive, fits a Postgres bigint', () => {
  const clock = fakeClock(MAX_TS);
  const gen = createGenerator({ clock, worker: 1023, maxAheadMs: 0 });
  let last = 0n;
  for (let i = 0; i < 4096; i++) last = gen.next();
  assert.equal(last, MAX_ID);
  assert.equal(MAX_ID, 9223372036854775807n);
});

test('lifetime and capacity, calculated', () => {
  const years = 2 ** 41 / (365.2425 * 24 * 3600 * 1000);
  assert.ok(years > 69.6 && years < 69.7, `${years}`);
  assert.equal(new Date(EPOCH_MS + MAX_TS).getUTCFullYear(), 2095);
  assert.equal(4096 * 1000, 4_096_000); // IDs per second and worker
  assert.equal(4096 * 1024, 4_194_304); // IDs per millisecond over all workers
  assert.equal(decode(MAX_ID).timestamp, EPOCH_MS + MAX_TS);
});

test('epoch limits: before the epoch and after 2^41 ms the generator refuses', () => {
  const early = createGenerator({ clock: fakeClock(-1), worker: 0 });
  assert.throws(() => early.next(), refuses('BEFORE_EPOCH'));
  const clock = fakeClock(MAX_TS);
  const gen = createGenerator({ clock, worker: 0 });
  assert.doesNotThrow(() => gen.next());
  clock.advance(1);
  assert.throws(() => gen.next(), refuses('EPOCH_EXHAUSTED'));
});

test('sequence overflow: the 4097th ID in one ms uses the next ms, no waiting, no duplicate', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 1 });
  const ids = Array.from({ length: 4097 }, () => gen.next());
  assert.equal(new Set(ids).size, 4097);
  assert.equal(decode(ids[4095]).sequence, 4095);
  assert.deepEqual([decode(ids[4096]).timestamp - decode(ids[4095]).timestamp, decode(ids[4096]).sequence], [1, 0]);
});

test('sequence overflow beyond the burst allowance refuses, and recovers when the clock moves', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 1, maxAheadMs: 5 });
  const ids: bigint[] = [];
  assert.throws(() => {
    for (;;) ids.push(gen.next());
  }, refuses('OVERLOAD'));
  assert.equal(ids.length, 4096 * 6); // the current ms and 5 borrowed ones
  clock.advance(10);
  const after = gen.next();
  assert.ok(after > ids.at(-1)!);
  assert.equal(decode(after).sequence, 0);
});

test('clock back by a few ms: keeps counting on the last timestamp, IDs still rise', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 2, maxAheadMs: 5 });
  const a = gen.next();
  clock.stepWall(-4);
  const b = gen.next();
  const c = gen.next();
  assert.ok(a < b && b < c);
  assert.equal(decode(b).timestamp, decode(a).timestamp);
  clock.stepWall(10); // caught up and past it
  const d = gen.next();
  assert.ok(d > c && decode(d).timestamp > decode(c).timestamp);
});

test('clock back by a lot: refuses, changes nothing, resumes when the clock is close again', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 2, maxAheadMs: 5 });
  const a = gen.next();
  clock.stepWall(-500);
  assert.throws(() => gen.next(), refuses('CLOCK_BACKWARDS'));
  assert.throws(() => gen.next(), refuses('CLOCK_BACKWARDS'));
  clock.stepWall(496);
  const b = gen.next();
  assert.ok(b > a);
});

test('random clock walk with steps back: every ID is new and larger than the one before', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 9, maxAheadMs: 5 });
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  let last = -1n;
  let made = 0;
  for (let i = 0; i < 200_000; i++) {
    if (rand() < 0.3) clock.stepWall(Math.floor(rand() * 9) - 4); // mostly -4..+4 ms
    if (rand() < 0.001) clock.stepWall(-50); // rare big step back, refused until undone
    try {
      const id = gen.next();
      assert.ok(id > last);
      last = id;
      made++;
    } catch (error) {
      assert.ok(error instanceof IdError);
      clock.stepWall(50);
    }
  }
  assert.ok(made > 150_000);
});

test('restart in the same ms: the new process needs the start floor, otherwise IDs repeat', () => {
  const clock = fakeClock();
  const before = createGenerator({ clock, worker: 3 });
  const old = [before.next(), before.next(), before.next()];
  const naive = createGenerator({ clock, worker: 3 });
  assert.equal(naive.next(), old[0]); // same worker, same ms, counter back at 0
  const safe = createGenerator({ clock, worker: 3, notBefore: before.nextFree });
  const fresh = [safe.next(), safe.next()];
  assert.ok(fresh[0] > old[2]);
});

test('restart after the clock stepped back: refuses until the clock passes the old IDs', () => {
  const clock = fakeClock();
  const before = createGenerator({ clock, worker: 3 });
  const last = before.next();
  clock.stepWall(-2000);
  const restarted = createGenerator({ clock, worker: 3, notBefore: before.nextFree });
  assert.throws(() => restarted.next(), refuses('CLOCK_BACKWARDS'));
  clock.stepWall(2000);
  assert.ok(restarted.next() > last);
});

test('two generators with the same worker number collide; different numbers do not', () => {
  const clock = fakeClock();
  const a = createGenerator({ clock, worker: 7 });
  const b = createGenerator({ clock, worker: 7 });
  assert.equal(a.next(), b.next());
  const c = createGenerator({ clock, worker: 8 });
  const seen = new Set<bigint>();
  for (let i = 0; i < 20_000; i++) {
    if (i % 1000 === 0) clock.advance(1);
    for (const id of [a.next(), c.next()]) assert.ok(!seen.has(id) && seen.add(id));
  }
});

test('JSON: numbers above 2^53 lose digits, strings do not', () => {
  const gen = createGenerator({ clock: fakeClock(40_000_000_000), worker: 1 });
  const [a, b] = [gen.next(), gen.next()];
  assert.ok(a > BigInt(Number.MAX_SAFE_INTEGER));
  assert.notEqual(a, b);
  assert.equal(Number(a), Number(b)); // two different IDs, one JavaScript number
  assert.equal(JSON.parse(`{"id":${a}}`).id, JSON.parse(`{"id":${b}}`).id);
  assert.notEqual(BigInt(JSON.parse(`{"id":${b}}`).id), b); // the sequence digits are gone
  assert.equal(BigInt(JSON.parse(JSON.stringify({ id: b.toString() })).id), b);
});

test('parseId accepts decimal 63-bit IDs only', () => {
  assert.equal(parseId('9223372036854775807'), MAX_ID);
  for (const bad of ['9223372036854775808', '-1', '01', '1e3', '0x10', '', ' 1', '1.5', '1'.repeat(30)]) assert.equal(parseId(bad), null, bad);
  assert.throws(() => createGenerator({ clock: fakeClock(), worker: 1024 }), RangeError);
});

test('the lease ceiling stops IDs past the time the lease covers', () => {
  const clock = fakeClock();
  const gen = createGenerator({ clock, worker: 1, ceiling: clock.sinceEpoch + 10 });
  clock.advance(10);
  assert.doesNotThrow(() => gen.next());
  clock.advance(1);
  assert.throws(() => gen.next(), refuses('CEILING'));
  gen.ceiling = clock.sinceEpoch + 100;
  assert.doesNotThrow(() => gen.next());
});
