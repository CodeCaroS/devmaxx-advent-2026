import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sign, verify } from '../src/tokens.ts';
import { createWaitingRoom, Gone, InvalidToken, QueueUnavailable } from '../src/waiting-room.ts';
import { fakeClock, fakeQueueStore } from './helpers.ts';
import { queueContract } from './queue-contract.ts';

queueContract('fake store', fakeQueueStore);

const SECRET = 'unit-test-secret';

test('tokens: forged, altered, wrong type and expired ones are refused', () => {
  const good = sign({ t: 'a', v: 'alice', exp: 2000 }, SECRET);
  assert.equal(verify(good, SECRET, 'a', 1000)?.v, 'alice');
  assert.equal(verify(good, 'other-secret', 'a', 1000), null);
  assert.equal(verify(good, SECRET, 'q', 1000), null, 'an admission is not a queue ticket');
  assert.equal(verify(good, SECRET, 'a', 2000), null, 'expired');
  const [body, mac] = good.split('.');
  const other = Buffer.from(JSON.stringify({ t: 'a', v: 'mallory', exp: 2000 })).toString('base64url');
  assert.equal(verify(`${other}.${mac}`, SECRET, 'a', 1000), null, 'payload swapped, signature kept');
  for (const junk of ['', 'x', `${body}.`, `.${mac}`, `${good}.x`, `${body}.${mac.slice(1)}`, 'a.b']) assert.equal(verify(junk, SECRET, 'a', 1000), null, junk);
});

function setup(overrides: Record<string, unknown> = {}) {
  const clock = fakeClock();
  const store = fakeQueueStore();
  const saleStart = clock.now + 60_000;
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647); // deterministic
  const room = createWaitingRoom({
    store, secret: SECRET, clock, random, saleStart, ratePerSec: 2, maxActive: 3, sessionMs: 120_000, staleMs: 30_000, ticketMs: 3_600_000, ...overrides,
  });
  return { clock, store, room, saleStart };
}

test('before the start nobody is admitted, however long they wait or poll', async () => {
  const { room, clock } = setup();
  const a = await room.join();
  assert.equal(a.state, 'waiting');
  assert.equal(a.opensInMs, 60_000);
  clock.tick(59_999);
  const again = await room.status(a.ticket!);
  assert.equal(again.state, 'waiting');
  assert.equal(room.open(), false);
});

test('everyone who came before the start is in random order, not in order of arrival', async () => {
  const { room, clock } = setup();
  const tickets: string[] = [];
  for (let i = 0; i < 40; i++) {
    tickets.push((await room.join()).ticket!);
    clock.tick(10);
  }
  const places = await Promise.all(tickets.map(async (t) => (await room.status(t)).position!));
  assert.deepEqual([...places].sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1), 'each place once');
  const inOrder = places.filter((p, i) => i > 0 && p > places[i - 1]).length;
  assert.ok(inOrder > 8 && inOrder < 32, `arrival order must not decide: ${inOrder} of 39 steps go up`);
});

test('latecomers queue behind everyone who came early, in order of arrival', async () => {
  const { room, clock, saleStart } = setup({ ratePerSec: 0.001 });
  const early = await room.join();
  clock.now = saleStart + 5;
  const late1 = await room.join();
  clock.tick(5);
  const late2 = await room.join();
  assert.equal((await room.status(early.ticket!)).position, 1);
  assert.equal((await room.status(late1.ticket!)).position, 2);
  assert.equal((await room.status(late2.ticket!)).position, 3);
});

test('admission follows the rate and the maximum, and the token names the visitor and expires with the session', async () => {
  const { room, clock, saleStart } = setup();
  const people = [];
  for (let i = 0; i < 6; i++) people.push(await room.join());
  clock.now = saleStart;
  await Promise.all(people.map((p) => room.status(p.ticket!))); // everybody is polling; the first poll starts the pace
  clock.tick(1000); // rate 2 per second
  const states = await Promise.all(people.map((p) => room.status(p.ticket!)));
  assert.equal(states.filter((s) => s.state === 'admitted').length, 2);
  clock.tick(10_000); // far more slots earned than the maximum of 3
  const later = await Promise.all(people.map((p) => room.status(p.ticket!)));
  const admitted = later.filter((s) => s.state === 'admitted');
  assert.equal(admitted.length, 3);
  assert.equal(states.find((s) => s.state === 'admitted')!.admissionExpiresAt, saleStart + 1000 + 120_000);
  const token = admitted[0].admission!;
  assert.ok(room.customer(token));
  clock.tick(120_001);
  assert.equal(room.customer(token), null, 'the admission has ended');
});

test('the server sets the polling interval: slower far back in the line, with jitter', async () => {
  const { room, clock, saleStart } = setup({ ratePerSec: 1 });
  clock.now = saleStart;
  const first = await room.join();
  await room.status(first.ticket!);
  const joined = [];
  for (let i = 0; i < 300; i++) {
    joined.push(await room.join());
    clock.tick(1);
  }
  const near = await Promise.all(joined.slice(0, 20).map((j) => room.status(j.ticket!)));
  const far = await room.status(joined.at(-1)!.ticket!);
  assert.ok(near.every((s) => s.pollMs! >= 750 && s.pollMs! <= 6000) && near[0].pollMs! <= 1250, 'near the front: a few seconds at most');
  assert.ok(far.pollMs! >= 7500 && far.pollMs! <= 12_500, `far back: about 10 s, got ${far.pollMs}`);
  assert.ok(new Set(near.map((s) => s.pollMs)).size > 3, 'jitter: not everybody polls at the same moment');
});

test('forged tickets and unknown visitors are told apart; nobody skips ahead with a made-up ticket', async () => {
  const { room, clock } = setup();
  const a = await room.join();
  await assert.rejects(room.status('garbage'), InvalidToken);
  await assert.rejects(room.status(a.ticket!.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), InvalidToken);
  const valid = sign({ t: 'q', v: 'never-joined', exp: clock.now + 10_000 }, SECRET);
  await assert.rejects(room.status(valid), Gone, 'signed correctly, but not in the queue');
  assert.equal(room.customer(a.ticket!), null, 'a ticket is not an admission');
});

test('Redis down: nobody new gets in, but an issued admission keeps working', async () => {
  const { room, clock, saleStart, store } = setup();
  const a = await room.join();
  clock.now = saleStart;
  await room.status(a.ticket!);
  clock.tick(1000);
  const admitted = await room.status(a.ticket!);
  assert.equal(admitted.state, 'admitted');
  store.down = true;
  await assert.rejects(room.join(), QueueUnavailable);
  await assert.rejects(room.status(a.ticket!), QueueUnavailable);
  assert.ok(room.customer(admitted.admission!), 'buying needs only the signature');
});
