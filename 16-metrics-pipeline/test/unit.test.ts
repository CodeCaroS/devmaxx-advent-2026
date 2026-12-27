import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Batch, Buffer } from '../src/buffer.ts';
import { parseReport, plan, type Point } from '../src/points.ts';
import { createApp } from '../src/server.ts';
import type { Store } from '../src/store.ts';
import { createWriter } from '../src/writer.ts';
import { serve } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 16, 12);
const DAY = 86_400_000;

test('reports: only points that can be stored get in', () => {
  const report = (point: object) => () => parseReport({ host: 'web-1', points: [{ metric: 'cpu', ts: NOW, value: 1, ...point }] }, NOW);
  assert.deepEqual(report({})(), [{ host: 'web-1', metric: 'cpu', ts: NOW, value: 1 }]);
  for (const bad of [{ metric: 'a b' }, { metric: undefined }, { value: '1' }, { value: null }, { value: 1.7e308 }, { value: -1e101 }, { ts: 1.5 }, { ts: NOW - 8 * DAY }, { ts: NOW + 3_600_000 }]) {
    assert.throws(report(bad), { status: 400 }, JSON.stringify(bad));
  }
  assert.throws(() => parseReport({ host: 'web-1', points: [] }, NOW), { status: 400 });
  assert.throws(() => parseReport({ host: 'web-1', points: [null] }, NOW), { status: 400 });
});

test('charts read the coarsest table that is fine enough', () => {
  const of = (ms: number, ago = 0) => plan(NOW - ago - ms, NOW - ago, 300, NOW);
  assert.deepEqual(of(3_600_000), { source: 'raw', stepMs: 12_000 });
  assert.deepEqual(of(DAY), { source: 'rollup_1m', stepMs: 300_000 });
  assert.deepEqual(of(365 * DAY), { source: 'rollup_1h', stepMs: 30 * 3_600_000 });
  assert.equal(of(3_600_000, 10 * DAY).source, 'rollup_1m', 'raw data of that day is gone');
  assert.equal(of(3_600_000, 90 * DAY).source, 'rollup_1h', 'minutes are gone too');
  assert.equal(plan(NOW - 10, NOW, 300, NOW).stepMs, 1000);
});

test('writer: confirms only after the database has it, and keeps the batch while the database is away', async () => {
  const batches: Batch[] = [{ ids: ['1', '2'], points: [{ host: 'h', metric: 'm', ts: 1, value: 1 }] }];
  const log: string[] = [];
  const buffer = {
    take: async () => (log.push('take'), batches.shift() ?? { ids: [], points: [] }),
    done: async (ids: string[]) => void log.push(`done ${ids}`),
  } as unknown as Buffer;
  let down = true;
  const step = createWriter(buffer, { write: async (points: Point[]) => { if (down) throw new Error('down'); log.push('write'); return points.length; } }, 'w');
  await assert.rejects(step());
  await assert.rejects(step());
  assert.deepEqual(log, ['take'], 'nothing confirmed, nothing new taken');
  down = false;
  await step();
  assert.deepEqual(log, ['take', 'write', 'done 1,2']);
});

test('HTTP: a full buffer refuses with 503 instead of dropping', async (t) => {
  let backlog = 0;
  const added: Point[][] = [];
  const buffer = { backlog: async () => backlog, add: async (points: Point[]) => void added.push(points) } as unknown as Buffer;
  let now = NOW;
  const call = await serve(t, createApp({ buffer, store: {} as Store, maxBacklog: 10, now: () => now }));
  const report = { host: 'h', points: [{ metric: 'cpu', ts: NOW, value: 1 }] };
  assert.equal((await call('POST', '/ingest', report)).status, 202);
  backlog = 10;
  now += 1000;
  assert.equal((await call('POST', '/ingest', report)).status, 503);
  assert.equal(added.length, 1);
  assert.equal((await call('GET', '/chart?host=h&metric=m&from=5&to=1')).status, 400);
  assert.equal((await call('GET', '/chart?host=h')).status, 400);
});
