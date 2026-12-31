import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBatcher } from '../src/batch.ts';
import { keyOf, seal } from '../src/seal.ts';
import { createApp } from '../src/server.ts';
import type { Added, Store, StoredCard } from '../src/store.ts';
import { midnight, wallClock, wavesOf, yearFor } from '../src/zones.ts';
// @ts-ignore plain JavaScript, the very code the page uses
import { newId, open } from '../public/card.js';
import { serve } from './helpers.ts';

const secret = 'a secret that is long enough for a test';
const iso = (at: number) => new Date(at).toISOString();

test('midnight comes at the right moment, also with half and three quarter hours and summer time', () => {
  assert.equal(iso(midnight('Pacific/Kiritimati', 2027)), '2026-12-31T10:00:00.000Z');
  assert.equal(iso(midnight('Pacific/Chatham', 2027)), '2026-12-31T10:15:00.000Z');
  assert.equal(iso(midnight('Australia/Sydney', 2027)), '2026-12-31T13:00:00.000Z');
  assert.equal(iso(midnight('Asia/Kolkata', 2027)), '2026-12-31T18:30:00.000Z');
  assert.equal(iso(midnight('Asia/Kathmandu', 2027)), '2026-12-31T18:15:00.000Z');
  assert.equal(iso(midnight('Europe/Berlin', 2027)), '2026-12-31T23:00:00.000Z');
  assert.equal(iso(midnight('America/St_Johns', 2027)), '2027-01-01T03:30:00.000Z');
  assert.equal(iso(midnight('Pacific/Pago_Pago', 2027)), '2027-01-01T11:00:00.000Z');
});

test('every zone is in exactly one wave, and there it is just midnight', () => {
  const waves = wavesOf(2027);
  assert.ok(waves.length >= 35 && waves.length <= 45, `${waves.length} waves`);
  const zones = waves.flatMap((w) => w.zones);
  assert.equal(new Set(zones).size, zones.length);
  for (const { opensAt, zones } of waves) {
    for (const zone of zones) {
      assert.equal(wallClock(zone, opensAt), Date.UTC(2027, 0, 1), zone);
      assert.equal(wallClock(zone, opensAt - 1000), Date.UTC(2026, 11, 31, 23, 59, 59), zone);
    }
  }
});

test('the year people wait for', () => {
  assert.equal(yearFor(Date.UTC(2026, 5, 1)), 2027);
  assert.equal(yearFor(Date.UTC(2026, 11, 31, 23)), 2027);
  assert.equal(yearFor(Date.UTC(2027, 0, 1, 12)), 2027, 'latecomers');
  assert.equal(yearFor(Date.UTC(2027, 1, 1)), 2028);
});

test('a sealed card opens in the browser code with the key of its wave only, and does not tell its length', async () => {
  const at = midnight('Europe/Berlin', 2027);
  const card = { from: 'Mia', text: 'Frohes neues Jahr! 🎆' };
  const sealed = seal(secret, 'x', at, card);
  assert.deepEqual(await open(sealed, keyOf(secret, at).toString('base64')), card);
  await assert.rejects(open(sealed, keyOf(secret, at + 1000).toString('base64')));
  await assert.rejects(open(sealed, keyOf(`${secret}!`, at).toString('base64')));
  assert.equal(seal(secret, 'x', at, card), sealed);
  assert.notEqual(seal(secret, 'y', at, card), sealed);
  assert.equal(seal(secret, 'x', at, { from: 'A', text: 'Hi' }).length, sealed.length);
  const long = { from: 'ä'.repeat(60), text: '🎆'.repeat(250) };
  assert.deepEqual(await open(seal(secret, 'x', at, long), keyOf(secret, at).toString('base64')), long);
});

test('ids are long, random and fit into a link', () => {
  const ids = new Set(Array.from({ length: 1000 }, newId));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.match(id, /^[\w-]{24}$/);
});

test('batches: one at a time, everybody gets the own answer, a failure hits only its batch', async () => {
  const sizes: number[] = [];
  let running = 0;
  const add = createBatcher<number, number>(async (items) => {
    assert.equal(++running, 1);
    sizes.push(items.length);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    if (items.includes(-1)) throw new Error('broken');
    return items.map((i) => i * 2);
  }, { max: 100, limit: 250 });
  assert.deepEqual(await Promise.all(Array.from({ length: 250 }, (_, i) => add(i))), Array.from({ length: 250 }, (_, i) => i * 2));
  assert.deepEqual(sizes, [100, 100, 50]);
  await assert.rejects(add(-1), /broken/);
  assert.equal(await add(4), 8);
  const full = Array.from({ length: 251 }, (_, i) => add(i));
  await assert.rejects(full[250], /Too many/);
  await Promise.all(full.slice(0, 250));
});

test('nobody gets a word before midnight, and the key exactly from then on', async (t) => {
  const opensAt = midnight('Europe/Berlin', 2027);
  let now = opensAt - 3_600_000;
  const cards = new Map<string, StoredCard>();
  const store: Store = {
    add: async (card): Promise<Added> => (cards.set(card.id, card), 'new'),
    get: async (id) => cards.get(id) ?? null,
    clink: async () => true,
    clinks: async () => 3,
    cardsPerWave: async () => new Map([[opensAt, 1]]),
    ping: async () => ({}) as any,
  };
  const call = await serve(t, createApp(store, { secret, now: () => now }));
  const id = newId();
  const sent = await call('PUT', `/cards/${id}`, { from: 'Mia', text: 'Geheim', zone: 'Europe/Berlin' });
  assert.deepEqual([sent.status, sent.body], [201, { id, opensAt }]);
  const early = await call('GET', `/cards/${id}`);
  assert.deepEqual(Object.keys(early.body).sort(), ['opensAt', 'sealed']);
  assert.ok(!Buffer.from(early.body.sealed, 'base64').includes('Geheim'));
  now = opensAt - 1;
  const refused = await call('GET', `/keys/${opensAt}`);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.key, undefined);
  assert.equal(refused.headers.get('x-accel-expires'), `@${opensAt / 1000 - 1}`);
  now = opensAt;
  const { status, body, headers } = await call('GET', `/keys/${opensAt}`);
  assert.equal(status, 200);
  assert.match(headers.get('cache-control')!, /immutable/);
  assert.deepEqual(await open(early.body.sealed, body.key), { from: 'Mia', text: 'Geheim' });
  assert.equal((await call('GET', `/cards/${id}`)).body.sealed, early.body.sealed);
  const world = (await call('GET', '/world')).body.waves;
  assert.equal(world.find((w: any) => w.zones.includes('Europe/Berlin')).cards, 1);
});

test('nonsense is refused, and a free opening time counts only for trials', async (t) => {
  const store = { add: async () => 'taken', get: async () => null, clink: async () => false } as unknown as Store;
  const call = await serve(t, createApp(store, { secret }));
  const trial = await serve(t, createApp({ ...store, add: async () => 'new' } as Store, { secret, trial: true }));
  const good = { from: 'Mia', text: 'Hallo', zone: 'Europe/Berlin' };
  const id = newId();
  for (const bad of [{ from: '' }, { from: 'x'.repeat(61) }, { text: ' ' }, { text: 'x'.repeat(501) }, { text: 5 }, { zone: 'Mars/Base' }, { zone: undefined }]) {
    assert.equal((await call('PUT', `/cards/${id}`, { ...good, ...bad })).status, 400, JSON.stringify(bad));
  }
  for (const zone of ['Asia/Kolkata', 'Asia/Calcutta']) {
    assert.equal((await trial('PUT', `/cards/${id}`, { ...good, zone })).body.opensAt, midnight('Asia/Kolkata', yearFor(Date.now())));
  }
  assert.equal((await call('PUT', '/cards/short', good)).status, 400);
  assert.equal((await call('PUT', `/cards/${id}`, good)).status, 409);
  assert.equal((await call('GET', `/cards/${id}`)).status, 404);
  assert.equal((await call('POST', `/cards/${id}/clinks`)).status, 404);
  assert.equal((await call('GET', '/keys/1500')).status, 400);
  assert.equal((await call('GET', '/keys/abc')).status, 404);
  const at = Math.ceil(Date.now() / 1000) * 1000 + 5000;
  assert.equal((await call('PUT', `/cards/${id}`, { ...good, zone: undefined, opensAt: at })).status, 400);
  assert.equal((await trial('PUT', `/cards/${id}`, { ...good, zone: undefined, opensAt: at })).body.opensAt, at);
  assert.equal((await trial('PUT', `/cards/${id}`, { ...good, zone: undefined, opensAt: at + 1 })).status, 400);
});
