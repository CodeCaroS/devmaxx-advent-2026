import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSuggest, decay, type Database, type TermRow } from '../src/suggest.ts';
import { createBlocklist } from '../src/text.ts';

const HOUR = 3600 * 1000;

/** A table in memory that behaves like the SQL: min hits filter, order by term, paging, decay on write. */
function fakeDb(halfLifeMs: number, clock: { now: number }) {
  const rows = new Map<string, TermRow>();
  const state = { down: false, writes: [] as Map<string, number>[], loads: 0, gate: null as Promise<void> | null };
  const db: Database = {
    async loadTerms(minHits, after, limit) {
      state.loads++;
      if (state.gate) await state.gate;
      if (state.down) throw new Error('db down');
      return [...rows.values()].filter((r) => r.hits >= minHits && r.term > after).sort((a, b) => (a.term < b.term ? -1 : 1)).slice(0, limit);
    },
    async addSearches(counts) {
      state.writes.push(new Map(counts));
      if (state.down) throw new Error('db down');
      for (const [term, n] of counts) {
        const row = rows.get(term);
        if (row) Object.assign(row, { hits: row.hits + n, score: decay(row.score, clock.now - row.scoredAt, halfLifeMs) + n, scoredAt: clock.now });
        else rows.set(term, { term, hits: n, score: n, scoredAt: clock.now });
      }
    },
  };
  return { db, rows, state };
}

function setup(options: { minHits?: number; blocked?: string[]; maxPending?: number; pageSize?: number } = {}) {
  const clock = { now: Date.UTC(2026, 11, 1) };
  const halfLifeMs = 24 * HOUR;
  const f = fakeDb(halfLifeMs, clock);
  const service = createSuggest({
    db: f.db,
    clock: () => clock.now,
    blocklist: () => createBlocklist(options.blocked ?? []),
    minHits: options.minHits ?? 5,
    halfLifeMs,
    pageSize: options.pageSize,
    maxPending: options.maxPending,
  });
  const add = (term: string, hits: number, ageHours = 0) => f.rows.set(term, { term, hits, score: hits, scoredAt: clock.now - ageHours * HOUR });
  return { ...f, service, clock, add };
}

test('before the first build there is no answer (the caller sends 503)', () => {
  assert.equal(setup().service.suggest('a'), null);
});

test('a term is suggested only after the minimum count, and only to a rebuilt index', async () => {
  const { service, add } = setup({ minHits: 5 });
  add('privat notiz', 1);
  add('wetter münchen', 5);
  await service.rebuild();
  assert.deepEqual(service.suggest('wetter')?.suggestions, ['wetter münchen']);
  assert.deepEqual(service.suggest('privat')?.suggestions, []);
});

test('ranking uses decayed counts: a recent burst overtakes an older, larger count', async () => {
  const { service, add, clock } = setup();
  add('glühwein', 1000, 24 * 7); // a week old: 1000 / 2^7 = 7.8
  add('glücksspiel', 100, 0);
  add('gläser', 60, 24); // a day old: 30
  await service.rebuild();
  assert.deepEqual(service.suggest('gl')?.suggestions, ['glücksspiel', 'gläser', 'glühwein']);
  clock.now += 24 * HOUR; // one day later nothing was searched again: order is unchanged, scores only shrink
  await service.rebuild();
  assert.deepEqual(service.suggest('gl')?.suggestions, ['glücksspiel', 'gläser', 'glühwein']);
  assert.ok(Math.abs(decay(1000, 7 * 24 * HOUR, 24 * HOUR) - 7.8125) < 1e-9);
});

test('blocked terms are not suggested and not recorded', async () => {
  const { service, add, state } = setup({ blocked: ['casino'] });
  add('casino spiele', 50);
  add('casper film', 50);
  await service.rebuild();
  assert.deepEqual(service.suggest('ca')?.suggestions, ['casper film']);
  assert.equal(service.record('Online Casino', 'c1'), false);
  await service.flush();
  assert.equal(state.writes.length, 0);
});

test('searches are written in one batch; one client counts once per term and window', async () => {
  const { service, state } = setup();
  for (let i = 0; i < 100; i++) service.record('Wetter Berlin', 'client-a'); // one person, 100 times
  for (const client of ['b', 'c', 'd']) service.record('wetter  berlin', client);
  service.record('kino köln', 'a');
  assert.equal(service.pending(), 2);
  assert.equal(await service.flush(), 2);
  assert.equal(state.writes.length, 1);
  assert.deepEqual([...state.writes[0]], [['wetter berlin', 4], ['kino köln', 1]]);
  assert.equal(await service.flush(), 0); // nothing pending: no database call
  assert.equal(state.writes.length, 1);
  service.record('wetter berlin', 'client-a'); // a new window: the same person counts again
  assert.equal(service.pending(), 1);
});

test('too short, too long, and personal-looking input is not recorded', () => {
  const { service } = setup();
  for (const text of ['a', 'x'.repeat(65), 'max@mail.de', '0171 1234567', '   ', 'https://a.example/x']) assert.equal(service.record(text, 'c'), false, text);
  assert.equal(service.pending(), 0);
});

test('a database that fails keeps the counts; the retry writes them, new ones are added', async () => {
  const { service, state } = setup();
  service.record('kino köln', 'a');
  state.down = true;
  await assert.rejects(service.flush());
  service.record('kino köln', 'b');
  service.record('theater köln', 'b');
  assert.equal(service.pending(), 2);
  state.down = false;
  await service.flush();
  assert.deepEqual([...state.writes.at(-1)!], [['kino köln', 2], ['theater köln', 1]]);
  assert.equal(service.stats().flushFailures, 1);
});

test('memory is bounded: a flood of distinct terms is dropped, known terms still count', () => {
  const { service } = setup({ maxPending: 10 });
  for (let i = 0; i < 100; i++) service.record(`term ${i}`, 'flood');
  assert.equal(service.pending(), 10);
  assert.equal(service.stats().searchesDropped, 90);
  assert.equal(service.record('term 3', 'other'), true);
});

test('database down: the last index keeps serving, the error is reported, recovery rebuilds', async () => {
  const { service, add, state } = setup();
  add('kino köln', 10);
  await service.rebuild();
  state.down = true;
  add('theater köln', 10);
  await assert.rejects(service.rebuild());
  assert.deepEqual(service.suggest('k')?.suggestions, ['kino köln']);
  assert.match(service.stats().lastError!, /db down/);
  assert.equal(service.ready(), true);
  state.down = false;
  await service.rebuild();
  assert.deepEqual(service.suggest('t')?.suggestions, ['theater köln']);
  assert.equal(service.stats().lastError, null);
});

test('database down from the start: not ready, and ready after the first successful build', async () => {
  const { service, state } = setup();
  state.down = true;
  await assert.rejects(service.rebuild());
  assert.equal(service.ready(), false);
  assert.equal(service.suggest('a'), null);
  state.down = false;
  await service.rebuild();
  assert.equal(service.ready(), true);
});

test('requests during a rebuild are answered from the old index, then the new one appears at once', async () => {
  const { service, add, state } = setup({ pageSize: 2 });
  add('alpha eins', 10);
  await service.rebuild();
  add('alpha zwei', 20);
  let release!: () => void;
  state.gate = new Promise((resolve) => (release = resolve));
  const building = service.rebuild();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 1000; i++) assert.deepEqual(service.suggest('alpha')?.suggestions, ['alpha eins']); // never blocked, never half built
  release();
  state.gate = null;
  await building;
  assert.deepEqual(service.suggest('alpha')?.suggestions, ['alpha zwei', 'alpha eins']);
});

test('the table is read page by page and every page is used', async () => {
  const { service, add, state } = setup({ pageSize: 3 });
  for (let i = 0; i < 10; i++) add(`wort ${String(i).padStart(2, '0')}`, 10 + i);
  await service.rebuild();
  assert.equal(state.loads, 4);
  assert.equal(service.stats().index.terms, 10);
  assert.equal(service.suggest('wort')?.suggestions.length, 10);
});

test('typed spelling does not matter: Muenchen, munchen, München', async () => {
  const { service, add } = setup();
  add('münchen', 50);
  await service.rebuild();
  for (const typed of ['Muen', 'munc', 'MÜN', ' mü']) assert.deepEqual(service.suggest(typed)?.suggestions, ['münchen'], typed);
  assert.deepEqual(service.suggest('   ')?.suggestions, []);
});

test('a NUL character never reaches the database: Postgres text rejects it and the batch could never be written', async () => {
  const { service, state } = setup();
  assert.equal(service.record('wetter\u0000berlin', 'c'), true);
  await service.flush();
  assert.deepEqual([...state.writes[0].keys()], ['wetter berlin']);
  assert.ok([...state.writes[0].keys()].every((k) => !k.includes('\0')));
});
