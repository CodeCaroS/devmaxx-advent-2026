import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import WebSocket from 'ws';
import { createHub } from '../src/chat.ts';
import { createApp } from '../src/server.ts';
import { issueToken } from '../src/token.ts';
import { fakeNetwork, fakeStore } from './fakes.ts';

const SECRET = 'test-secret';

async function start() {
  const f = fakeStore();
  await f.store.createConversation('c1', ['alice', 'bob']);
  const hub = createHub({ store: f.store, bus: fakeNetwork().bus(), log: () => {} });
  const app = createApp({ hub, store: f.store, secret: SECRET, origins: ['http://chat.test'], devTokens: true, maxConnections: 3, maxPayload: 1024 });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = (app.server.address() as AddressInfo).port;
  const token = (user: string) => issueToken(SECRET, user, Date.now());
  const open = async (user: string, options: any = {}, query = `token=${token(user)}`) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`, options);
    const inbox: any[] = [];
    ws.on('message', (data) => inbox.push(JSON.parse(data.toString())));
    await once(ws, 'open');
    const next = async (type: string) => {
      for (let i = 0; i < 200 && !inbox.some((m) => m.t === type); i++) await new Promise((r) => setTimeout(r, 5));
      return inbox.find((m) => m.t === type);
    };
    return { ws, inbox, next };
  };
  const rejected = (user: string, options: any = {}, query?: string) =>
    new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query ?? `token=${token(user)}`}`, options);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!));
      ws.on('open', () => reject(new Error('connected')));
      ws.on('error', () => {});
    });
  return { app, port, open, rejected, token, close: () => (app.closeSockets(), app.server.close(), app.server.closeAllConnections()) };
}

test('WebSocket: refused without token, with a bad token, from a foreign origin', async (t) => {
  const s = await start();
  t.after(s.close);
  assert.equal(await s.rejected('alice', {}, ''), 401);
  assert.equal(await s.rejected('alice', {}, 'token=alice.1.xyz'), 401);
  assert.equal(await s.rejected('alice', { headers: { origin: 'http://evil.test' } }), 403);
  // No Origin header (not a browser) and the allowed one both get in.
  const [a, b] = await Promise.all([s.open('alice'), s.open('alice', { headers: { origin: 'http://chat.test' } })]);
  a.ws.close();
  b.ws.close();
});

test('WebSocket: send, ack and live delivery between two devices', async (t) => {
  const s = await start();
  t.after(s.close);
  const [alice, bob] = await Promise.all([s.open('alice'), s.open('bob')]);
  bob.ws.send(JSON.stringify({ t: 'sync', conv: 'c1', after: 0 }));
  await bob.next('caught_up');
  alice.ws.send(JSON.stringify({ t: 'send', conv: 'c1', id: 'x1', body: 'hello' }));
  assert.equal((await alice.next('ack')).seq, 1);
  assert.equal((await bob.next('msg')).body, 'hello');
});

test('WebSocket: a frame over the payload limit closes the connection with 1009', async (t) => {
  const s = await start();
  t.after(s.close);
  const { ws } = await s.open('alice');
  ws.send('x'.repeat(2000));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1009);
});

test('WebSocket: connection limit', async (t) => {
  const s = await start();
  t.after(s.close);
  const sockets = await Promise.all([s.open('alice'), s.open('alice'), s.open('alice')]);
  assert.equal(await s.rejected('alice'), 503);
  sockets.forEach((c) => c.ws.close());
});

test('heartbeat: a socket that never answers the ping is dropped on the second tick', async (t) => {
  const s = await start();
  t.after(s.close);
  const silent = await s.open('alice', { autoPong: false });
  const healthy = await s.open('bob');
  s.app.heartbeat(); // ping sent
  await new Promise((r) => setTimeout(r, 50)); // the healthy client's pong needs a moment on the loopback
  assert.equal(s.app.connections(), 2);
  s.app.heartbeat(); // silent one never ponged
  await once(silent.ws, 'close');
  assert.equal(healthy.ws.readyState, WebSocket.OPEN);
  for (let i = 0; i < 100 && s.app.connections() > 1; i++) await new Promise((r) => setTimeout(r, 5)); // the server sees the close a moment later
  assert.equal(s.app.connections(), 1);
});

test('HTTP: tokens, conversations, message pages', async (t) => {
  const s = await start();
  t.after(s.close);
  const base = `http://127.0.0.1:${s.port}`;
  const call = (path: string, init: RequestInit & { user?: string } = {}) =>
    fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(init.user ? { authorization: `Bearer ${s.token(init.user)}` } : {}) } });
  assert.equal((await call('/api/conversations/c1/messages')).status, 401);
  assert.equal((await call('/api/conversations/c1/messages', { user: 'mallory' })).status, 403);
  assert.equal((await call('/api/conversations/c1/messages?limit=0', { user: 'alice' })).status, 400);
  assert.deepEqual(await (await call('/api/conversations/c1/messages', { user: 'alice' })).json(), { messages: [] });
  const create = (body: object, user = 'alice') => call('/api/conversations', { method: 'POST', body: JSON.stringify(body), user });
  assert.equal((await create({ id: 'c2', members: ['alice', 'bob'] })).status, 201);
  assert.equal((await create({ id: 'c2', members: ['alice', 'bob'] })).status, 409);
  assert.equal((await create({ id: 'c3', members: ['bob', 'carol'] })).status, 403);
  assert.equal((await create({ id: 'c3', members: ['alice'] })).status, 400);
  assert.equal((await call('/api/token', { method: 'POST', body: JSON.stringify({ user: 'bad user' }) })).status, 400);
  const { token } = await (await call('/api/token', { method: 'POST', body: JSON.stringify({ user: 'dora' }) })).json();
  assert.match(token, /^dora\.\d+\./);
});

test('HTTP: a conversation needs two different members', async (t) => {
  const s = await start();
  t.after(s.close);
  const res = await fetch(`http://127.0.0.1:${s.port}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token('alice')}` },
    body: JSON.stringify({ id: 'solo', members: ['alice', 'alice'] }),
  });
  assert.equal(res.status, 400);
});

test('an upgrade request with an unreadable address is refused and harms nobody else', async (t) => {
  const s = await start();
  t.after(s.close);
  const alice = await s.open('alice');
  const socket = connect(s.port, '127.0.0.1');
  socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  const [answer] = await once(socket, 'data');
  assert.match(String(answer), /^HTTP\/1\.1 404/);
  assert.equal(alice.ws.readyState, WebSocket.OPEN);
});
