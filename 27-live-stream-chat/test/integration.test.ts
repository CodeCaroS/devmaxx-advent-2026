import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createClient } from 'redis';
import WebSocket from 'ws';
import { createHub } from '../src/hub.ts';
import { openLog, type Event } from '../src/log.ts';
import { createApp } from '../src/server.ts';

// Needs Redis: `docker compose --profile test run --rm --build test`
const url = process.env.REDIS_URL;
const options = { skip: !url, timeout: 30_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => unknown, ms = 5000) {
  for (const end = Date.now() + ms; !(await check()); await sleep(10)) if (Date.now() > end) throw new Error('Timed out waiting');
}

async function gateway(t: TestContext, { keep = 1000, logKeep = 20_000, slowModeMs = 0, maxBacklog = 1024 * 1024 } = {}) {
  const log = await openLog(url!, { keep: logKeep });
  const hub = createHub(log, { tickMs: 20, keep });
  const { server, closeSockets } = createApp({ hub, log, modToken: 'secret', slowModeMs, maxBacklog });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    closeSockets();
    server.close();
    server.closeAllConnections();
    await hub.stop();
    log.close();
  };
  t.after(stop);
  const mod = (method: string, path: string, body?: object, token = 'secret') =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.status);
  return { port, server, closeSockets, log, hub, stop, mod };
}
type Gateway = Awaited<ReturnType<typeof gateway>>;

/** A viewer that remembers everything and can come back at another gateway. */
function viewer(t: TestContext, room: string, user = 'ann') {
  const v = {
    events: [] as Event[],
    answers: [] as any[],
    position: null as string | null,
    missed: false,
    socket: null as WebSocket | null,
    texts: () => v.events.flatMap((e) => ('text' in e ? [e.text] : [])),
    async connect(g: Gateway) {
      let first = true;
      const after = v.position ? `&after=${v.position}` : '';
      const socket = (v.socket = new WebSocket(`ws://127.0.0.1:${g.port}/ws?room=${room}&user=${encodeURIComponent(user)}${after}`));
      socket.on('error', () => {});
      const joined = new Promise<void>((resolve, reject) => {
        socket.on('close', () => reject(new Error('closed')));
        socket.on('message', (data) => {
          const message = JSON.parse(data.toString());
          if (!message.events) return v.answers.push(message);
          v.events.push(...message.events);
          v.position = message.position;
          v.missed ||= message.missed === true;
          if (first) resolve();
          first = false;
        });
      });
      await joined;
    },
    async drop() {
      v.socket!.terminate();
      await once(v.socket!, 'close');
    },
    say: (text: string, key: string = randomUUID()) => v.socket!.send(JSON.stringify({ key, text })),
  };
  t.after(() => v.socket?.terminate());
  return v;
}
const newRoom = () => `room-${randomUUID().slice(0, 8)}`;
const range = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);

test('messages reach everybody on all gateways, all of them, in the same order', options, async (t) => {
  const [a, b] = await Promise.all([gateway(t), gateway(t)]);
  const room = newRoom();
  const people = Array.from({ length: 10 }, (_, i) => viewer(t, room, `user ${i}`));
  await Promise.all(people.map((p, i) => p.connect(i % 2 ? a : b)));
  for (let i = 0; i < 20; i++) for (const p of people) p.say(`text ${i}`);
  await until(() => people.every((p) => p.events.length === 200));
  for (const p of people) assert.deepEqual(p.events, people[0].events);
});

test('back after a break, at another gateway: exactly the missing messages', options, async (t) => {
  const [a, b] = await Promise.all([gateway(t), gateway(t, { keep: 5 })]);
  const room = newRoom();
  const [p, watcher] = [viewer(t, room), viewer(t, room)];
  await p.connect(a);
  await a.log.send(room, 'x', 'before', 'k-before');
  await until(() => p.events.length === 1);
  await p.drop();
  await watcher.connect(b);
  for (const text of range(30)) await a.log.send(room, 'x', text, `k-${text}`); // more than gateway b has in memory
  await until(() => watcher.events.length >= 30);
  await p.connect(b);
  assert.deepEqual(p.texts(), ['before', ...range(30)]);
  assert.equal(p.missed, false);
});

test('people come and go while messages flow: nobody misses or repeats one', options, async (t) => {
  const gateways = await Promise.all([gateway(t, { keep: 20 }), gateway(t, { keep: 20 })]);
  const room = newRoom();
  const people = Array.from({ length: 12 }, () => viewer(t, room));
  await Promise.all(people.map((p, i) => p.connect(gateways[i % 2])));
  let sending = true;
  const moving = people.map(async (p) => {
    while (sending) {
      await sleep(Math.random() * 100);
      await p.drop();
      await sleep(Math.random() * 100);
      await p.connect(gateways[Math.floor(Math.random() * 2)]);
    }
  });
  const texts = range(500);
  for (const text of texts) await gateways[0].log.send(room, 'x', text, `k-${text}`);
  sending = false;
  await Promise.all(moving);
  await until(() => people.every((p) => p.events.length >= 500));
  for (const p of people) assert.deepEqual(p.texts(), texts);
});

test('away for too long: the client is told that something is missing', options, async (t) => {
  const g = await gateway(t, { logKeep: 100, keep: 10 });
  const room = newRoom();
  const p = viewer(t, room);
  await p.connect(g);
  await g.log.send(room, 'x', 'first', 'k-first');
  await until(() => p.events.length === 1);
  await p.drop();
  for (const text of range(1000)) await g.log.send(room, 'x', text, `k-${text}`);
  await p.connect(g);
  await until(() => p.texts().at(-1) === 'm999');
  assert.ok(p.missed);
});

test('sent twice with the same key: shown once', options, async (t) => {
  const g = await gateway(t);
  const p = viewer(t, newRoom());
  await p.connect(g);
  p.say('hello', 'same-key-1');
  p.say('hello', 'same-key-1');
  await until(() => p.answers.length === 2);
  await sleep(100);
  assert.deepEqual(p.texts(), ['hello']);
});

test('moderation: removed and banned, also for people who come later', options, async (t) => {
  const g = await gateway(t);
  const room = newRoom();
  const [ann, bob, late] = [viewer(t, room, 'ann'), viewer(t, room, 'bob'), viewer(t, room, 'late')];
  await Promise.all([ann.connect(g), bob.connect(g)]);
  ann.say('nice');
  bob.say('spam');
  bob.say('more spam');
  await until(() => ann.events.length === 3);
  const spam = ann.events.find((e) => 'text' in e && e.text === 'spam')!;
  assert.equal(await g.mod('DELETE', `/rooms/${room}/messages/${spam.id}`, undefined, 'wrong!'), 401);
  assert.equal(await g.mod('DELETE', `/rooms/${room}/messages/${spam.id}`), 204);
  assert.equal(await g.mod('POST', `/rooms/${room}/bans`, { user: 'bob' }), 204);
  await until(() => ann.events.length === 5);
  assert.deepEqual(ann.events.slice(3).map(({ id, ...rest }) => rest), [{ removed: spam.id }, { banned: 'bob' }]);
  await late.connect(g);
  assert.deepEqual(late.texts(), ['nice']);
  bob.say('again');
  await until(() => bob.answers.some((a) => a.reason === 'banned'));
});

test('too fast, nonsense, foreign website', options, async (t) => {
  const g = await gateway(t, { slowModeMs: 60_000 });
  const room = newRoom();
  const p = viewer(t, room);
  await p.connect(g);
  for (const text of range(4)) p.say(text);
  await until(() => p.answers.length === 4);
  assert.equal(p.answers.filter((a) => a.reason === 'too-fast' && a.waitMs > 50_000).length, 1);
  p.socket!.send('nonsense');
  const [code] = await once(p.socket!, 'close');
  assert.equal(code, 1008);
  const status = async (query: string, origin?: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${g.port}/ws?${query}`, origin ? { origin } : {});
    socket.on('error', () => {});
    const [, res] = await once(socket, 'unexpected-response');
    return res.statusCode;
  };
  assert.equal(await status(`room=${room}&user=ann`, 'https://evil.example'), 403);
  assert.equal(await status(`room=UP&user=ann`), 400);
  assert.equal(await status(`room=${room}&user=ann&after=x`), 400);
  await until(() => g.hub.rooms() === 0);
});

test('a viewer that does not read is cut off and does not slow down the others', options, async (t) => {
  const g = await gateway(t, { maxBacklog: 100_000 });
  const room = newRoom();
  const [slow, fast] = [viewer(t, room), viewer(t, room)];
  await Promise.all([slow.connect(g), fast.connect(g)]);
  slow.socket!.pause();
  let n = 0;
  await until(async () => {
    await Promise.all(range(200).map(() => g.log.send(room, 'x', 'y'.repeat(500), `k-${n++}`)));
    return g.hub.viewers() === 1;
  }, 20_000);
  await until(() => fast.events.length === n);
});

test('the log loses its connection: viewers stay and get everything afterwards', options, async (t) => {
  const g = await gateway(t);
  const p = viewer(t, newRoom());
  await p.connect(g);
  const admin = createClient({ url });
  await admin.connect();
  await admin.sendCommand(['CLIENT', 'KILL', 'TYPE', 'normal', 'SKIPME', 'yes']);
  admin.destroy();
  await until(async () => {
    p.say('still here', 'after-the-cut');
    await sleep(200);
    return p.texts().length > 0;
  });
  assert.deepEqual(p.texts(), ['still here']);
});

test('a broken request line ends one connection, not the server', options, async (t) => {
  const g = await gateway(t);
  const socket = connect(g.port, '127.0.0.1');
  socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  const [data] = await once(socket, 'data');
  assert.match(data.toString(), /^HTTP\/1\.1 400/);
  await viewer(t, newRoom()).connect(g);
});

test('stopping does not wait for a viewer that no longer answers', options, async (t) => {
  const g = await gateway(t);
  const p = viewer(t, newRoom());
  await p.connect(g);
  p.socket!.pause(); // never reads the goodbye
  const closed = once(g.server, 'close');
  g.server.close();
  g.closeSockets(200);
  await closed;
});

test('the log expired and began again while somebody was away: something may be missing', options, async (t) => {
  const g = await gateway(t);
  const room = newRoom();
  const p = viewer(t, room);
  await p.connect(g);
  await g.log.send(room, 'x', 'before', 'k-before');
  await until(() => p.events.length === 1);
  await p.drop();
  await until(() => g.hub.rooms() === 0);
  const admin = createClient({ url });
  await admin.connect();
  await admin.del(`{${room}}:chat`);
  admin.destroy();
  await sleep(5);
  await g.log.send(room, 'x', 'after', 'k-after');
  assert.equal(await g.log.reaches(room, p.position!), false);
  await p.connect(g);
  assert.deepEqual([p.texts(), p.missed], [['before', 'after'], true]);
  const early = viewer(t, newRoom());
  await early.connect(g); // position 0-0: was there from the start, misses nothing
  await early.drop();
  await early.connect(g);
  assert.equal(early.missed, false);
});
