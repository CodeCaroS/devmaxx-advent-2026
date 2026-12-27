import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connectBuffer } from '../src/buffer.ts';
import { connect } from '../src/pg.ts';
import type { Point } from '../src/points.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { createWriter } from '../src/writer.ts';
import { freshSchema, sleep } from './helpers.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;
const skipDb = { skip: !DATABASE_URL };
const skipBoth = { skip: !DATABASE_URL || !REDIS_URL };
const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / HOUR) * HOUR;

async function startStore(t: TestContext) {
  const db = await connect(await freshSchema(t), SCHEMA);
  t.after(() => db.close());
  return { db, store: createStore(db) };
}
const startBuffer = async (t: TestContext) => {
  const buffer = await connectBuffer(REDIS_URL!, `t${Date.now()}-${Math.random()}:`);
  t.after(() => buffer.close());
  return buffer;
};
const series = (n: number, over: Partial<Point> = {}): Point[] => Array.from({ length: n }, (_, i) => ({ host: 'h', metric: 'cpu', ts: NOW - 2 * HOUR + i * 1000, value: i, ...over }));

test('a batch written twice, also in parallel, counts once in all three tables', skipDb, async (t) => {
  const { store } = await startStore(t);
  const points = series(300);
  const added = await Promise.all([store.write(points), store.write([...points].reverse()), store.write(points)]);
  assert.equal(added.reduce((a, b) => a + b), 300);
  assert.equal(await store.write([...points, points[0]]), 0);
  assert.deepEqual(await store.counts(), { raw: 300, minutes: 300, hours: 300 });
});

test('late points land in the right minute and hour', skipDb, async (t) => {
  const { store } = await startStore(t);
  await store.write([{ host: 'h', metric: 'cpu', ts: NOW - 60_000, value: 10 }]);
  await store.write([{ host: 'h', metric: 'cpu', ts: NOW - 3 * 24 * HOUR, value: 99 }, { host: 'h', metric: 'cpu', ts: NOW - 59_000, value: 20 }]);
  const minute = await store.chart('h', 'cpu', NOW - 24 * HOUR, NOW, 300, NOW);
  assert.deepEqual([minute.source, minute.points.map((p) => [p.count, p.avg, p.min, p.max])], ['rollup_1m', [[2, 15, 10, 20]]]);
  const year = await store.chart('h', 'cpu', NOW - 365 * 24 * HOUR, NOW, 300, NOW);
  assert.equal(year.source, 'rollup_1h');
  assert.deepEqual(year.points.map((p) => p.max).sort(), [20, 99]);
});

test('raw, minute and hour data agree on count, average, minimum and maximum', skipDb, async (t) => {
  const { store } = await startStore(t);
  await store.write(series(3600, { ts: undefined }).map((p, i) => ({ ...p, ts: NOW - HOUR + i * 1000, value: Math.sin(i) * 50 })));
  const total = async (points: number, now: number) => {
    const { source, points: rows } = await store.chart('h', 'cpu', NOW - HOUR, NOW, points, now);
    const count = rows.reduce((s, r) => s + r.count, 0);
    return { source, count, avg: rows.reduce((s, r) => s + r.avg * r.count, 0) / count, min: Math.min(...rows.map((r) => r.min)), max: Math.max(...rows.map((r) => r.max)) };
  };
  const results = [await total(300, NOW), await total(30, NOW), await total(1, NOW)];
  assert.deepEqual(results.map((r) => r.source), ['raw', 'rollup_1m', 'rollup_1h']);
  for (const r of results) {
    assert.deepEqual([r.count, r.min, r.max], [3600, results[0].min, results[0].max]);
    assert.ok(Math.abs(r.avg - results[0].avg) < 1e-9);
  }
});

test('retention drops whole raw days, the hour data stays', skipDb, async (t) => {
  const { store } = await startStore(t);
  await store.write([{ host: 'h', metric: 'cpu', ts: NOW - 6 * 24 * HOUR, value: 1 }, { host: 'h', metric: 'cpu', ts: NOW, value: 2 }]);
  assert.equal(await store.retain(NOW), 0);
  assert.equal(await store.retain(NOW + 5 * 24 * HOUR), 1);
  assert.deepEqual(await store.counts(), { raw: 1, minutes: 2, hours: 2 });
});

test('a writer dies between taking and confirming: another one finishes, nothing lost, nothing double', skipBoth, async (t) => {
  const { store } = await startStore(t);
  const buffer = await startBuffer(t);
  for (let i = 0; i < 20; i++) await buffer.add(series(50, { host: `h${i}` }));
  const dead = await buffer.take('dead', 8, 10, 60_000);
  await store.write(dead.points); // committed, but the confirmation never happened
  assert.equal((await buffer.take('dead', 4, 10, 60_000)).ids.length, 4); // taken, not even written
  await sleep(60);
  const steps = ['a', 'b'].map((name) => createWriter(buffer, store, name, { batch: 3, blockMs: 10, abandonedMs: 50 }));
  for (let i = 0; i < 60 && (await buffer.backlog()) > 0; i++) await Promise.all(steps.map((step) => step()));
  assert.equal(await buffer.backlog(), 0);
  assert.deepEqual(await store.counts(), { raw: 1000, minutes: 1000, hours: 1000 });
});
