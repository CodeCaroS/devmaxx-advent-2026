import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHub } from '../src/chat.ts';
import { fakeClient, fakeNetwork, fakeStore } from './fakes.ts';

async function setup(opts: { pageSize?: number; maxBuffer?: number; replicas?: number } = {}) {
  const f = fakeStore();
  await f.store.createConversation('c1', ['alice', 'bob', 'carol']);
  const net = fakeNetwork();
  const hubs = Array.from({ length: opts.replicas ?? 1 }, () => createHub({ store: f.store, bus: net.bus(), pageSize: opts.pageSize, maxBuffer: opts.maxBuffer, log: () => {}, sleep: async () => {} }));
  const connect = async (user: string, hubIndex = 0, after?: number, buffered?: number) => {
    const c = fakeClient(buffered);
    const session = hubs[hubIndex].attach(user, c.client);
    if (after !== undefined) {
      session.message(JSON.stringify({ t: 'sync', conv: 'c1', after }));
      await session.idle();
    }
    return { ...c, session, send: async (id: string, body = 'hi', conv = 'c1') => (session.message(JSON.stringify({ t: 'send', conv, id, body })), await session.idle()) };
  };
  return { ...f, net, hubs, connect };
}

test('send: seq counts up and every message is published', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  await alice.send('m1');
  await alice.send('m2');
  assert.deepEqual(alice.out.filter((m) => m.t === 'ack').map((a) => a.seq), [1, 2]);
  assert.deepEqual(s.net.state.published, [1, 2]);
});

test('ack is sent even when the publish hangs', async () => {
  const f = fakeStore();
  await f.store.createConversation('c1', ['alice', 'bob']);
  const hub = createHub({ store: f.store, log: () => {}, bus: { publish: () => new Promise(() => {}), subscribe() {}, unsubscribe() {}, listen() {}, up: () => true } });
  const c = fakeClient();
  const session = hub.attach('alice', c.client);
  session.message(JSON.stringify({ t: 'send', conv: 'c1', id: 'a', body: 'x' }));
  await session.idle();
  assert.equal(c.out[0].t, 'ack');
});

test('resend after a lost ack returns the same seq and stores nothing twice', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  await alice.send('m1', 'hello');
  await alice.send('m1', 'hello');
  const acks = alice.out.filter((m) => m.t === 'ack');
  assert.deepEqual(acks.map((a) => [a.seq, a.duplicate]), [[1, false], [1, true]]);
  assert.equal(s.convs.get('c1')!.messages.length, 1);
  assert.deepEqual(alice.msgs(), [1]); // the sender's own device gets it once, not twice
  await alice.send('m1', 'other text');
  assert.equal(alice.out.at(-1).code, 'conflict');
});

test('a failed store is reported, nothing is acknowledged, the retry works', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  s.hooks.failSend = true;
  await alice.send('m1');
  assert.equal(alice.out.at(-1).code, 'unavailable');
  assert.equal(alice.out.filter((m) => m.t === 'ack').length, 0);
  s.hooks.failSend = false;
  await alice.send('m1');
  assert.equal(alice.out.at(-1).seq, 1);
});

test('one connection keeps the order of its sends even when the first is slow', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  let open!: () => void;
  s.hooks.sendGate = new Promise((resolve) => (open = resolve));
  alice.session.message(JSON.stringify({ t: 'send', conv: 'c1', id: 'first', body: 'a' }));
  alice.session.message(JSON.stringify({ t: 'send', conv: 'c1', id: 'second', body: 'b' }));
  open();
  await alice.session.idle();
  assert.deepEqual(alice.out.filter((m) => m.t === 'ack').map((a) => [a.id, a.seq]), [['first', 1], ['second', 2]]);
});

test('non-members can neither send, sync nor read positions', async () => {
  const s = await setup();
  const mallory = await s.connect('mallory');
  await mallory.send('m1');
  mallory.session.message(JSON.stringify({ t: 'sync', conv: 'c1', after: 0 }));
  await mallory.session.idle();
  assert.deepEqual(mallory.out.map((m) => m.code), ['forbidden', 'forbidden']);
  assert.equal(s.convs.get('c1')!.messages.length, 0);
});

test('invalid input gets an error and the connection stays open', async () => {
  const s = await setup();
  const alice = await s.connect('alice');
  for (const raw of ['not json', '[]', '{"t":"nope"}', '{"t":"send","conv":"c1","id":"x"}', '{"t":"send","conv":"c1","id":"bad id","body":"x"}', JSON.stringify({ t: 'send', conv: 'c1', id: 'x', body: 'a'.repeat(4001) }), JSON.stringify({ t: 'send', conv: 'c1', id: 'x', body: 'a\u0000b' }),'{"t":"sync","conv":"c1","after":-1}', '{"t":"sync","conv":"c1","after":1.5}']) {
    alice.session.message(raw);
  }
  await alice.session.idle();
  assert.equal(alice.out.length, 9);
  assert.ok(alice.out.every((m) => m.t === 'error' && m.code === 'bad_request'));
  assert.equal(alice.state.closed, undefined);
});

test('catch-up after an offline period: everything missed, in pages, in order', async () => {
  const s = await setup({ pageSize: 100 });
  const bob = await s.connect('alice');
  for (let i = 1; i <= 250; i++) await bob.send(`m${i}`);
  const phone = await s.connect('bob', 0, 10);
  assert.deepEqual(phone.msgs(), Array.from({ length: 240 }, (_, i) => i + 11));
  assert.equal(phone.out.at(-1).t, 'caught_up');
  assert.equal(s.calls.fetch, 3); // 100 + 100 + 40
});

test('catch-up and live delivery: a message stored while the page is read is neither lost nor doubled', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  await alice.send('m1');
  await alice.send('m2');
  // The page [1, 2] is read; before it is sent, alice stores and publishes message 3.
  let injected = false;
  s.hooks.beforeFetch = async () => {
    if (injected) return;
    injected = true;
    await alice.send('m3');
  };
  const bob = await s.connect('bob', 0, 0);
  assert.deepEqual(bob.msgs(), [1, 2, 3]);
  // The same event again (a resend publishes twice) changes nothing.
  await alice.send('m3');
  await alice.send('m4');
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2, 3, 4]);
});

test('a publish that Redis drops is repaired: by the next message (gap) and by reconcile (last message)', async () => {
  const s = await setup({ replicas: 2 });
  const alice = await s.connect('alice', 0, 0);
  const bob = await s.connect('bob', 1, 0); // another replica: only the bus reaches him
  await alice.send('m1');
  s.net.state.dropIf = (m) => m.seq === 2;
  await alice.send('m2');
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1]);
  s.net.state.dropIf = undefined;
  await alice.send('m3'); // seq 3 arrives, cursor is 1: the hub reads 2 and 3 from the database
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2, 3]);

  s.net.state.dropIf = (m) => m.seq === 4;
  await alice.send('m4'); // the last message is lost and nothing follows it
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2, 3]);
  await s.hubs[1].reconcile();
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2, 3, 4]);
});

test('Redis down: messages are stored and acknowledged, the same replica delivers at once, others on reconcile', async () => {
  const s = await setup({ replicas: 2 });
  s.net.state.down = true;
  const alice = await s.connect('alice', 0, 0);
  const carol = await s.connect('carol', 0, 0);
  const bob = await s.connect('bob', 1, 0);
  await alice.send('m1');
  await alice.send('m2');
  assert.deepEqual(alice.out.filter((m) => m.t === 'ack').map((a) => a.seq), [1, 2]);
  await carol.session.idle();
  assert.deepEqual(carol.msgs(), [1, 2]);
  assert.deepEqual(bob.msgs(), []);
  await s.hubs[1].reconcile();
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2]);
  assert.equal(s.hubs[0].stats().redis, 'down');
});

test('a slow client is cut with 1013 instead of buffering without limit', async () => {
  const s = await setup({ maxBuffer: 1000 });
  const alice = await s.connect('alice', 0, 0);
  const bob = await s.connect('bob', 0, 0, 5000);
  await alice.send('m1');
  await bob.session.idle();
  assert.equal(bob.state.closed, 1013);
  assert.deepEqual(bob.msgs(), []);
  // Back with a fresh connection, the message is still there.
  const again = await s.connect('bob', 0, 0);
  assert.deepEqual(again.msgs(), [1]);
});

test('closing the last connection of a conversation unsubscribes from Redis', async () => {
  const s = await setup();
  const a = await s.connect('alice', 0, 0);
  const b = await s.connect('bob', 0, 0);
  assert.deepEqual(s.net.subscribed(0), ['c1']);
  a.session.close();
  assert.deepEqual(s.net.subscribed(0), ['c1']);
  b.session.close();
  assert.deepEqual(s.net.subscribed(0), []);
});

test('a failing database during catch-up leaves the cursor alone; reconcile finishes the job', async () => {
  const s = await setup();
  const alice = await s.connect('alice', 0, 0);
  await alice.send('m1');
  await alice.send('m2');
  s.hooks.failFetch = true;
  const bob = await s.connect('bob', 0, 0);
  assert.deepEqual(bob.msgs(), []);
  assert.equal(bob.out.at(-1).code, 'unavailable');
  s.hooks.failFetch = false;
  await s.hubs[0].reconcile();
  await bob.session.idle();
  assert.deepEqual(bob.msgs(), [1, 2]);
});

test('a connection that closes while its sync is waiting for the database is not registered afterwards', async () => {
  const s = await setup();
  const original = s.store.positions;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  s.store.positions = async (...args) => (await gate, original(...args));
  const bob = await s.connect('bob');
  bob.session.message(JSON.stringify({ t: 'sync', conv: 'c1', after: 0 }));
  bob.session.close(); // the device dropped while the membership check was running
  open();
  await bob.session.idle();
  assert.equal(s.hubs[0].stats().conversations, 0, 'no dead connection stays registered');
  assert.deepEqual(s.net.subscribed(0), [], 'and the Redis channel is not kept open for it');
});

test('answers obey the buffer limit too, and an invalid id is not sent back', async () => {
  const s = await setup({ maxBuffer: 1000 });
  const alice = await s.connect('alice');
  await alice.send('x'.repeat(5000));
  assert.deepEqual(alice.out, [{ t: 'error', code: 'bad_request' }]);
  alice.state.buffered = 1001;
  await alice.send('m1');
  assert.equal(alice.out.length, 1, 'nothing more was written');
  assert.equal(alice.state.closed, 1013);
});
