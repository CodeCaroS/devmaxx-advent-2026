import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect as dial, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { listen } from '../src/listen.ts';
import { connect } from '../src/pg.ts';
import { createRooms } from '../src/rooms.ts';
import { createApp } from '../src/server.ts';
import { Session } from '../src/session.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema, sleep, until } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };

async function instance(t: TestContext, url: string) {
  const db = await connect(url, SCHEMA);
  const store = createStore(db);
  const rooms = createRooms(store);
  // Test schemas share one database, so notifications of other tests arrive here too; unknown names are ignored.
  const listener = listen(url, 'docs', (doc) => void rooms.changed(doc).catch(() => {}), () => void rooms.refreshAll().catch(() => {}));
  await listener.first;
  const app = createApp({ rooms, health: store.ping });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    app.server.closeAllConnections();
    app.closeSockets();
    app.server.close();
    await listener.stop();
    await db.close();
  });
  return { url: `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`, rooms, store, db };
}

const site = () => Math.random().toString(36).slice(2).padEnd(12, '0').slice(0, 12);
function device(t: TestContext, name: string) {
  const session = new Session(name, site());
  let ws: WebSocket | null = null;
  return {
    session,
    async online(url: string) {
      const mine = (ws = new WebSocket(url));
      ws.on('open', () => session.connected((m) => mine.send(JSON.stringify(m))));
      ws.on('message', (data) => session.receive(JSON.parse(data.toString())));
      ws.on('error', () => {});
      t.after(() => mine.terminate());
      await until(() => session.ready);
    },
    offline() {
      ws?.terminate();
      session.disconnected();
    },
  };
}

test('six people on two instances, with cut connections: one text for all', options, async (t) => {
  const url = await freshSchema(t);
  const instances = await Promise.all([instance(t, url), instance(t, url)]);
  const name = `doc-${site()}`;
  const devices = Array.from({ length: 6 }, () => device(t, name));
  await Promise.all(devices.map((d, i) => d.online(instances[i % 2].url)));
  await Promise.all(devices.map(async (d, i) => {
    for (let step = 0; step < 40; step++) {
      const chars = Array.from(d.session.doc.text());
      const at = Math.floor(Math.random() * (chars.length + 1));
      if (Math.random() < 0.3) chars.splice(at, 2);
      else chars.splice(at, 0, `${i}`, 'ä');
      d.session.edit(chars.join(''));
      await sleep(Math.random() * 10);
      if (step % 13 === 12) {
        d.offline(); // possibly before the last batch was confirmed
        d.session.edit(d.session.doc.text() + `[${i} offline]`);
        await d.online(instances[(i + step) % 2].url);
      }
    }
  }));
  const [{ store }] = instances;
  await until(async () => devices.every((d) => d.session.unsent === 0) && new Set(devices.map((d) => d.session.seq)).size === 1 && (await store.after(name, devices[0].session.seq)).length === 0);
  assert.equal(new Set(devices.map((d) => d.session.doc.text())).size, 1);
  for (let i = 0; i < 6; i++) assert.ok(devices[0].session.doc.has(devices[i].session.doc.idBefore(1)!));
  // Somebody who opens the document only now sees the same.
  const late = device(t, name);
  await late.online(instances[1].url);
  assert.equal(late.session.doc.text(), devices[0].session.doc.text());
});

test('a batch sent twice is stored once; long documents open from a snapshot', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const name = `doc-${site()}`;
  const a = device(t, name);
  await a.online(app.url);
  a.session.edit('x');
  await until(() => a.session.unsent === 0);
  const [first] = await app.store.after(name, 0);
  assert.equal(await app.store.append(name, first.site, first.n, first.ops), false);
  assert.equal((await app.store.after(name, 0)).length, 1);
  for (let i = 0; i < 520; i++) a.session.edit(a.session.doc.text() + (i % 10));
  await until(() => a.session.unsent === 0, 30_000);
  assert.ok((await app.store.snapshot(name)).seq >= 500);
  a.offline();
  await until(() => app.rooms.size() === 0);
  const b = device(t, name);
  await b.online(app.url);
  assert.equal(b.session.doc.text(), a.session.doc.text());
  assert.equal(b.session.seq, 521);
});

test('the connection for notifications breaks: the document catches up', options, async (t) => {
  const url = await freshSchema(t);
  const [one, two] = await Promise.all([instance(t, url), instance(t, url)]);
  const name = `doc-${site()}`;
  const [a, b] = [device(t, name), device(t, name)];
  await Promise.all([a.online(one.url), b.online(two.url)]);
  await one.db.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = 'LISTEN docs' AND pid <> pg_backend_pid()`);
  a.session.edit('typed while nobody listened');
  await until(() => b.session.doc.text() === a.session.doc.text());
});

test('foreign websites and broken messages are turned away', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const refused = new WebSocket(app.url, { origin: 'https://evil.example' });
  const [error] = await once(refused, 'error');
  assert.match(error.message, /403/);
  for (const text of ['nonsense', '{"t":"ops","n":1,"ops":[]}', '{"t":"join","doc":"a b","site":"aaaaaaaa","since":0}', 'null']) {
    const ws = new WebSocket(app.url);
    await once(ws, 'open');
    ws.send(text);
    assert.equal((await once(ws, 'close'))[0], 1008, text);
  }
});

test('a new document, cut off before anything was stored: what is typed offline and right after reaches everybody', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const name = `doc-${site()}`;
  const [a, b] = [device(t, name), device(t, name)];
  await a.online(app.url);
  a.offline();
  a.session.edit('hello');
  // The moment between the answer to the join and the resent batch coming back.
  const receive = a.session.receive.bind(a.session);
  a.session.receive = (message) => {
    receive(message);
    if (message.t === 'init') a.session.edit(`${a.session.doc.text()} WORLD`);
  };
  await a.online(app.url);
  await until(() => a.session.unsent === 0);
  await b.online(app.url);
  assert.equal(a.session.doc.text(), 'hello WORLD');
  assert.equal(b.session.doc.text(), 'hello WORLD');
});

test('the batch was stored, only its confirmation got lost: it counts as saved after reconnecting', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const a = device(t, `doc-${site()}`);
  await a.online(app.url);
  const receive = a.session.receive.bind(a.session);
  a.session.receive = () => {}; // everything from now on gets lost
  a.session.edit('hello');
  await until(async () => (await app.store.after(a.session.name, 0)).length === 1);
  a.offline();
  a.session.receive = receive;
  await a.online(app.url);
  await until(() => a.session.unsent === 0);
  assert.equal(a.session.doc.text(), 'hello');
});

test('a document larger than the send buffer opens, also for somebody far behind', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const name = `doc-${site()}`;
  const state = Array.from({ length: 200_000 }, (_, i) => [`${i + 1}.aaaaaaaaaaaa`, 'x'] as [string, string]);
  await app.db.query('INSERT INTO docs VALUES ($1, 5000)', [name]);
  await app.store.saveSnapshot(name, 5000, state);
  const a = device(t, name);
  await a.online(app.url);
  assert.equal(a.session.doc.text().length, 200_000);
  const b = device(t, name);
  b.session.seq = 10;
  await b.online(app.url);
  assert.equal(b.session.doc.text().length, 200_000);
});

test('loading fails once: nobody is left in a room that gets no news', options, async (t) => {
  const { store } = await instance(t, await freshSchema(t));
  let broken = true;
  const rooms = createRooms({ ...store, snapshot: (name) => (broken ? ((broken = false), Promise.reject(new Error('database gone'))) : store.snapshot(name)) });
  const got: string[] = [];
  const join = JSON.stringify({ t: 'join', doc: 'x', site: 'aaaaaaaa', since: 0 });
  const peer = () => rooms.connect({ send: (m) => void got.push(m.t), close: () => {} });
  const first = peer();
  await assert.rejects(first.message(join), /database gone/);
  first.close();
  assert.deepEqual([got, rooms.size()], [[], 0]);
  await peer().message(join);
  assert.deepEqual(got, ['init', 'ready']);
});

test('an unreadable address gets a 404 and the process lives on', options, async (t) => {
  const app = await instance(t, await freshSchema(t));
  const socket = dial(Number(new URL(app.url).port), '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write('GET // HTTP/1.1\r\nHost: x\r\n\r\n');
  const [answer] = await once(socket, 'data');
  assert.match(String(answer), /^HTTP\/1\.1 404/);
});
