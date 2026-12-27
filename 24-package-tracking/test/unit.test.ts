import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoader } from '../src/loader.ts';
import { buildView, happenedAt, type Scan, type Status } from '../src/view.ts';
import { sleep } from './helpers.ts';

const received = new Date('2026-12-24T18:00:00Z');
const scan = (status: Status, time: string, id = status): Scan => ({ id, status, place: 'Hub', at: new Date(`2026-12-24T${time}Z`), receivedAt: received });

test('the view is the same for every order of arrival', () => {
  const scans = [scan('picked_up', '06:00:00'), scan('in_transit', '08:00:00', 'a'), scan('in_transit', '10:00:00', 'b'), scan('out_for_delivery', '10:00:00'), scan('delivered', '14:00:00')];
  const expected = buildView(scans);
  assert.equal(expected.status, 'delivered');
  assert.deepEqual(expected.history.map((h) => h.status), ['delivered', 'out_for_delivery', 'in_transit', 'in_transit', 'picked_up']);
  for (let i = 0; i < 50; i++) assert.deepEqual(buildView(scans.toSorted(() => Math.random() - 0.5)), expected);
});

test('delivered stays delivered, except when it is returned', () => {
  const late = [scan('delivered', '14:00:00'), scan('in_transit', '15:00:00')];
  assert.equal(buildView(late).status, 'delivered');
  assert.equal(buildView([...late, scan('returned', '16:00:00')]).status, 'returned');
});

test('scanners with a wrong clock: the time of arrival counts', () => {
  const at = (s: string) => happenedAt({ at: new Date(s), receivedAt: received }).toISOString();
  assert.equal(at('2026-12-22T10:00:00Z'), '2026-12-22T10:00:00.000Z', 'two days without network is fine');
  assert.equal(at('2027-12-24T10:00:00Z'), received.toISOString());
  assert.equal(at('1970-01-01T00:00:00Z'), received.toISOString());
});

test('loader: many questions, few queries, everybody gets the right answer', async () => {
  const queries: string[][] = [];
  const load = createLoader(async (keys) => (queries.push(keys), await sleep(5), new Map(keys.filter((k) => k !== 'none').map((k) => [k, k.toUpperCase()]))), { parallel: 1, max: 60 });
  const first = load('early');
  await new Promise(setImmediate); // the first query is out now
  const answers = await Promise.all([first, load('none'), ...Array.from({ length: 300 }, (_, i) => load(`k${i % 100}`))]);
  assert.deepEqual(answers.slice(0, 4), ['EARLY', null, 'K0', 'K1']);
  assert.deepEqual(queries.map((q) => q.length), [1, 60, 41]);
});

test('loader: a failed query fails its callers only', async () => {
  let fail = true;
  const load = createLoader(async (keys) => {
    if (fail) throw new Error('down');
    return new Map(keys.map((k) => [k, 1]));
  });
  await assert.rejects(load('a'), /down/);
  fail = false;
  assert.equal(await load('a'), 1);
});
