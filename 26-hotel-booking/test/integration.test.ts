import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { addDays } from '../src/dates.ts';
import { connect } from '../src/pg.ts';
import { createApp } from '../src/server.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema, serve, sleep } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };
const day = (n: number) => addDays(new Date().toISOString().slice(0, 10), n + 10);
let counter = 0;

async function start(t: TestContext, { rooms = 2, holdMs = 60_000 } = {}) {
  const db = await connect(await freshSchema(t), SCHEMA);
  t.after(() => db.close());
  const store = createStore(db, { holdMs });
  const { roomTypeIds } = await store.addHotel({ name: 'Post', city: 'Bonn', roomTypes: [{ name: 'Double', guests: 2, rooms, priceCents: 10_000 }] });
  const call = await serve(t, createApp(store));
  const book = (from: number, to: number, over: object = {}, key = `booking-${counter++}`) =>
    call('POST', '/bookings', { roomTypeId: roomTypeIds[0], from: day(from), to: day(to), ...over }, { 'idempotency-key': key });
  const free = async (from: number, to: number) => (await call('GET', `/search?city=Bonn&from=${day(from)}&to=${day(to)}`)).body.rooms[0]?.free ?? 0;
  return { db, store, call, book, free, type: roomTypeIds[0] };
}

test('100 guests want the last 5 rooms: 5 get one', options, async (t) => {
  const { book, store, free } = await start(t, { rooms: 5 });
  const statuses = (await Promise.all(Array.from({ length: 100 }, () => book(0, 3)))).map((a) => a.status);
  assert.equal(statuses.filter((s) => s === 201).length, 5);
  assert.equal(statuses.filter((s) => s === 409).length, 95);
  assert.equal(await free(0, 1), 0);
  assert.equal(await store.audit(), 0);
});

test('all nights or none; departure and arrival on the same day fit', options, async (t) => {
  const { book, free, store } = await start(t, { rooms: 1 });
  assert.equal((await book(2, 3)).status, 201);
  assert.equal((await book(0, 5)).status, 409);
  assert.equal(await free(0, 5), 0, 'one full night in the middle spoils it');
  assert.equal((await book(0, 2)).status, 201);
  assert.equal((await book(3, 5)).status, 201);
  assert.equal(await store.audit(), 0);
});

test('random overlapping stays, cancelled and confirmed at the same time: the books stay right', options, async (t) => {
  const { book, call, store } = await start(t, { rooms: 3 });
  const seen = new Set<number>();
  await Promise.all(Array.from({ length: 150 }, async () => {
    const from = Math.floor(Math.random() * 10);
    const { status, body } = await book(from, from + 1 + Math.floor(Math.random() * 6), { rooms: 1 + Math.floor(Math.random() * 2) });
    seen.add(status);
    if (status !== 201) return;
    const steps = [call('POST', `/bookings/${body.id}/confirm`), call('POST', `/bookings/${body.id}/cancel`), call('POST', `/bookings/${body.id}/cancel`)];
    await Promise.all(Math.random() < 0.7 ? steps : steps.slice(0, 1));
  }));
  assert.deepEqual([...seen].sort(), [201, 409]);
  assert.equal(await store.audit(), 0);
});

test('the same key: one booking, also in parallel and with a full house', options, async (t) => {
  const { book, store } = await start(t, { rooms: 1 });
  const answers = await Promise.all(Array.from({ length: 10 }, () => book(0, 2, {}, 'double-click')));
  assert.deepEqual(answers.map((a) => a.status).sort(), [...Array(9).fill(200), 201]);
  assert.equal(new Set(answers.map((a) => a.body.id)).size, 1);
  assert.equal((await book(0, 3, {}, 'double-click')).status, 422);
  assert.equal(await store.audit(), 0);
});

test('a hold runs out: not confirmable, the room is free again, once', options, async (t) => {
  const { book, call, store, free } = await start(t, { rooms: 1, holdMs: 50 });
  const { body } = await book(0, 2);
  await sleep(60);
  assert.equal((await call('POST', `/bookings/${body.id}/confirm`)).status, 409, 'too late, although nobody cleaned up yet');
  assert.equal(await free(0, 2), 0);
  await Promise.all([store.expire(), store.expire(), call('POST', `/bookings/${body.id}/cancel`)]);
  assert.equal(await free(0, 2), 1);
  assert.equal(await store.audit(), 0);
});

test('confirmed stays confirmed; price is fixed at booking', options, async (t) => {
  const { book, call, store, type } = await start(t, { holdMs: 100 });
  await call('PUT', '/admin/prices', { roomTypeId: type, from: day(1), to: day(2), priceCents: 25_000 });
  const { body } = await book(0, 2, { rooms: 2 });
  assert.equal(body.totalCents, 70_000);
  assert.equal((await call('POST', `/bookings/${body.id}/confirm`)).body.status, 'confirmed');
  await call('PUT', '/admin/prices', { roomTypeId: type, from: day(0), to: day(5), priceCents: 1 });
  await sleep(110);
  await store.expire();
  const { body: later } = await call('GET', `/bookings/${body.id}`);
  assert.deepEqual([later.status, later.totalCents, later.from, later.to], ['confirmed', 70_000, day(0), day(2)]);
  assert.equal((await call('POST', `/bookings/${body.id}/confirm`)).status, 200, 'again does no harm');
});

test('search: city, size, price order, and never beyond the calendar', options, async (t) => {
  const { store, call } = await start(t);
  await store.addHotel({ name: 'Rose', city: 'Bonn', roomTypes: [{ name: 'Family', guests: 4, rooms: 1, priceCents: 9000 }] });
  const search = async (query: string) => (await call('GET', `/search?${query}`)).body.rooms?.map((r: any) => r.hotel);
  assert.deepEqual(await search(`city=Bonn&from=${day(0)}&to=${day(2)}`), ['Rose', 'Post']);
  assert.deepEqual(await search(`city=Bonn&from=${day(0)}&to=${day(2)}&guests=3`), ['Rose']);
  assert.deepEqual(await search(`city=Ulm&from=${day(0)}&to=${day(2)}`), []);
  assert.deepEqual(await search(`city=Bonn&from=${day(388)}&to=${day(395)}`), []);
});

test('the calendar grows again after weeks without the app, and bookings stay as they are', options, async (t) => {
  const { db, store, book } = await start(t);
  const count = async () => (await db.query('SELECT count(*)::int AS n, sum(booked)::int AS booked FROM nights')).rows[0];
  await book(0, 2);
  const before = await count();
  await db.query('DELETE FROM nights WHERE night > current_date + 350');
  assert.ok((await count()).n < before.n);
  await store.extendCalendar();
  assert.deepEqual(await count(), before);
  assert.ok(before.booked > 0);
});

test('HTTP: bad input', options, async (t) => {
  const { book, call } = await start(t);
  for (const over of [{ from: '2020-01-01' }, { to: day(0) }, { to: day(31) }, { from: '2027-02-30' }, { rooms: 0 }, { roomTypeId: 'x' }]) assert.equal((await book(0, 2, over)).status, 400, JSON.stringify(over));
  assert.equal((await book(0, 2, { roomTypeId: 999 })).status, 409);
  assert.equal((await call('GET', '/bookings/00000000-0000-0000-0000-000000000000')).status, 404);
  assert.equal((await call('GET', '/search?city=Bonn')).status, 400);
});
