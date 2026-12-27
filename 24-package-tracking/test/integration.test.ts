import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connect } from '../src/pg.ts';
import { createApp } from '../src/server.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema, serve } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };

async function start(t: TestContext) {
  const db = await connect(await freshSchema(t), SCHEMA);
  t.after(() => db.close());
  const call = await serve(t, createApp(createStore(db, db)));
  const send = (...scans: object[]) => call('POST', '/scans', { scans });
  return { call, send, db };
}
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const scan = (id: string, status: string, minutes: number, pkg = 'pkg-1') => ({ id, package: pkg, status, place: 'Köln', at: ago(minutes) });

test('late, twice and in the wrong order: the page shows the truth', options, async (t) => {
  const { call, send } = await start(t);
  assert.equal((await call('GET', '/packages/pkg-1')).status, 404);
  assert.equal((await send(scan('s-04', 'delivered', 5), scan('s-01', 'picked_up', 600))).body.added, 2);
  assert.equal((await call('GET', '/packages/pkg-1')).body.status, 'delivered');
  assert.equal((await send(scan('s-03', 'out_for_delivery', 100), scan('s-04', 'delivered', 5), scan('s-03', 'out_for_delivery', 100))).body.added, 1);
  const { body } = await call('GET', '/packages/pkg-1');
  assert.deepEqual(body.history.map((h: any) => h.status), ['delivered', 'out_for_delivery', 'picked_up']);
  assert.equal(body.askAgainSeconds, 0);
});

test('ETag: 304 until something new comes in, a repeated scan is nothing new', options, async (t) => {
  const { call, send } = await start(t);
  await send(scan('s-01', 'in_transit', 60));
  const etag = (await call('GET', '/packages/pkg-1')).headers.get('etag')!;
  const again = () => call('GET', '/packages/pkg-1', undefined, { 'if-none-match': etag });
  assert.equal((await again()).status, 304);
  await send(scan('s-01', 'in_transit', 60));
  assert.equal((await again()).status, 304);
  await send(scan('s-02', 'out_for_delivery', 1));
  const fresh = await again();
  assert.deepEqual([fresh.status, fresh.body.status], [200, 'out_for_delivery']);
});

test('scans of the same packages in many batches at once: none is missing', options, async (t) => {
  const { call, send } = await start(t);
  const all = Array.from({ length: 1000 }, (_, i) => scan(`scan-${i}`, 'in_transit', i, `pkg-${i % 10}`)).sort(() => Math.random() - 0.5);
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => send(...all.slice(i * 50, i * 50 + 50), ...all.slice(0, 20))));
  assert.ok(answers.every((a) => a.status === 200));
  assert.equal(answers.reduce((sum, a) => sum + a.body.added, 0), 1000);
  for (let i = 0; i < 10; i++) assert.equal((await call('GET', `/packages/pkg-${i}`)).body.history.length, 100);
});

test('bad input is refused as a whole', options, async (t) => {
  const { call, send } = await start(t);
  const good = scan('s-01', 'in_transit', 1);
  for (const bad of [null, { ...good, id: 'x' }, { ...good, status: 'lost' }, { ...good, at: '2026-12-24' }, { ...good, at: '2026-99-24T00:00:00Z' }, { ...good, place: 5 }, { ...good, package: "'; --" }]) {
    assert.equal((await send(good, bad as object)).status, 400);
  }
  assert.equal((await send()).status, 400);
  assert.equal((await call('GET', '/packages/pkg-1')).status, 404);
  assert.match((await fetch(`${call.base}/`)).headers.get('content-type')!, /text\/html/);
});
