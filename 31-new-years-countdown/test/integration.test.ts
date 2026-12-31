import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connect } from '../src/pg.ts';
import { createApp } from '../src/server.ts';
import { createStore, SCHEMA } from '../src/store.ts';
// @ts-ignore plain JavaScript, the very code the page uses
import { fetchKey, newId, open } from '../public/card.js';
import { freshSchema, serve } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };
const secret = 'a secret that is long enough for a test';
const second = (ms: number) => Math.ceil((Date.now() + ms) / 1000) * 1000;

/** Two replicas on the same database. */
async function start(t: TestContext) {
  const url = await freshSchema(t);
  const replicas = [];
  for (let i = 0; i < 2; i++) {
    const db = await connect(url, SCHEMA);
    const store = createStore(db);
    replicas.push({ db, store, call: await serve(t, createApp(store, { secret, trial: true })) });
    t.after(() => db.close());
  }
  return replicas;
}
const card = (opensAt: number, text = 'Frohes neues Jahr!') => ({ from: 'Mia', text, opensAt });

test('from writing to opening, with the code of the page', options, async (t) => {
  const [a, b] = await start(t);
  const opensAt = second(1000);
  const id = newId();
  assert.equal((await a.call('PUT', `/cards/${id}`, card(opensAt))).status, 201);
  const { sealed } = (await b.call('GET', `/cards/${id}`)).body;
  assert.equal((await b.call('GET', `/keys/${opensAt}`)).status, 403);
  assert.equal((await b.call('POST', `/cards/${id}/clinks`)).status, 404, 'nobody drinks to a closed card');
  const key = await fetchKey(opensAt, b.call.base); // asks again until midnight
  assert.ok(Date.now() >= opensAt);
  assert.deepEqual(await open(sealed, key), { from: 'Mia', text: 'Frohes neues Jahr!' });
});

test('the same card sent many times to both replicas is one card; another one cannot take its id', options, async (t) => {
  const [a, b] = await start(t);
  const opensAt = second(60_000);
  const ids = Array.from({ length: 50 }, newId);
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => ids.map((id) => (i % 2 ? a : b).call('PUT', `/cards/${id}`, card(opensAt)))).flat());
  assert.equal(answers.filter((r) => r.status === 201).length, 50);
  assert.equal(answers.filter((r) => r.status === 200).length, 350);
  assert.equal((await a.store.cardsPerWave()).get(opensAt), 50);
  assert.equal((await b.call('PUT', `/cards/${ids[0]}`, card(opensAt, 'Etwas anderes'))).status, 409);
  assert.equal((await b.call('PUT', `/cards/${ids[0]}`, card(opensAt + 1000))).status, 409);
  // Two different cards want the same new id at the same moment: one gets it.
  const id = newId();
  const both = await Promise.all(['eins', 'zwei'].map((text) => a.call('PUT', `/cards/${id}`, card(opensAt, text))));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await a.store.cardsPerWave()).get(opensAt), 51);
});

test('3000 people clink glasses on two replicas: every one counts', options, async (t) => {
  const [a, b] = await start(t);
  const opensAt = second(-5000);
  const ids = Array.from({ length: 3 }, newId);
  await Promise.all(ids.map((id) => a.call('PUT', `/cards/${id}`, card(opensAt))));
  const now = Date.now();
  const all = await Promise.all(Array.from({ length: 3000 }, (_, i) => (i % 2 ? a : b).store.clink({ id: ids[i % 3], now })));
  assert.ok(all.every(Boolean));
  assert.equal(await a.store.clink({ id: newId(), now }), false);
  for (const id of ids) assert.equal((await b.call('GET', `/cards/${id}/clinks`)).body.clinks, 1000);
});

test('without the database the keys still go out', options, async (t) => {
  const [a] = await start(t);
  const opensAt = second(-5000);
  const id = newId();
  await a.call('PUT', `/cards/${id}`, card(opensAt));
  const { sealed } = (await a.call('GET', `/cards/${id}`)).body;
  t.mock.method(a.db, 'query', () => Promise.reject(new Error('Database is gone')));
  t.mock.method(console, 'error', () => {});
  assert.equal((await a.call('GET', `/cards/${id}`)).status, 503);
  assert.equal((await open(sealed, (await a.call('GET', `/keys/${opensAt}`)).body.key)).from, 'Mia');
});
