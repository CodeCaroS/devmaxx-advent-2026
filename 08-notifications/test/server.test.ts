import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Api } from '../src/db.ts';
import { createApp } from '../src/server.ts';

function fakeApi() {
  const keys = new Map<string, Record<string, unknown>>();
  const users = new Set(['u1']);
  const store = async (n: Record<string, unknown>) => {
    const old = keys.get(n.dedupeKey as string);
    if (old) return { created: false, row: old };
    const row = { id: 'x', ...n };
    keys.set(n.dedupeKey as string, row);
    return { created: true, row };
  };
  const api = {
    upsertUser: async (id: string) => void users.add(id),
    user: async (id: string) => (users.has(id) ? ({ id } as never) : null),
    createNotification: store,
    createCampaign: store,
    notification: async () => null,
    campaign: async () => null,
    stats: async () => ({}),
    ping: async () => {},
  } as unknown as Api;
  return { api, keys };
}

async function start() {
  const { api, keys } = fakeApi();
  const server = createApp(api, { urgentTtlMs: 600_000, marketingTtlMs: 86_400_000 }, () => 1_000_000).listen(0, '127.0.0.1');
  server.unref(); // a failed assertion must not keep the test process alive
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, type = 'application/json') => {
    const res = await fetch(base + path, { method, headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { call, keys, close: () => (server.closeAllConnections(), server.close()) };
}

const note = { dedupeKey: 'login-42', userId: 'u1', category: 'login_code', priority: 'urgent', title: 'Code', body: '123456' };

test('same dedupe key twice: 201 then 200, one notification; changed content: 409', async () => {
  const s = await start();
  assert.equal((await s.call('POST', '/notifications', note)).status, 201);
  assert.equal((await s.call('POST', '/notifications', note)).status, 200);
  assert.equal(s.keys.size, 1);
  assert.equal((await s.call('POST', '/notifications', { ...note, body: '999999' })).status, 409);
  s.close();
});

test('urgent and marketing get their own default expiry', async () => {
  const s = await start();
  assert.equal((await s.call('POST', '/notifications', note)).body.expiresAt, 1_000_000 + 600_000);
  const m = await s.call('POST', '/notifications', { ...note, dedupeKey: 'm1', priority: 'marketing' });
  assert.equal(m.body.expiresAt, 1_000_000 + 86_400_000);
  s.close();
});

test('validation: 400 for bad input, 404 for an unknown user', async () => {
  const s = await start();
  assert.equal((await s.call('POST', '/notifications', { ...note, priority: 'high' })).status, 400);
  assert.equal((await s.call('POST', '/notifications', { ...note, dedupeKey: '' })).status, 400);
  assert.equal((await s.call('POST', '/notifications', { ...note, expiresAt: '1970-01-01T00:00:00Z' })).status, 400, 'already expired');
  assert.equal((await s.call('POST', '/notifications', { ...note, userId: 'nobody' })).status, 404);
  assert.equal((await s.call('POST', '/notifications', 'not json')).status, 400);
  assert.equal((await s.call('POST', '/notifications', note, 'text/plain')).status, 400);
  assert.equal((await s.call('POST', '/notifications', { ...note, body: 'x'.repeat(20_000) })).status, 400, 'body limit');
  s.close();
});

test('user settings: IANA zone and quiet hours are validated', async () => {
  const s = await start();
  const ok = { timeZone: 'Europe/Berlin', quietHours: { start: '22:00', end: '07:00' }, optOut: ['promo'], marketingCapPerDay: 2, deviceToken: 'abc' };
  assert.equal((await s.call('PUT', '/users/u2', ok)).status, 200);
  for (const timeZone of ['Asia/Kolkata', 'Asia/Ho_Chi_Minh', 'UTC']) assert.equal((await s.call('PUT', '/users/u2', { ...ok, timeZone })).status, 200, timeZone);
  assert.equal((await s.call('PUT', '/users/u2', { ...ok, timeZone: 'Mars/Olympus' })).status, 400);
  assert.equal((await s.call('PUT', '/users/u2', { ...ok, timeZone: '+02:00' })).status, 400, 'offsets are not IANA names');
  assert.equal((await s.call('PUT', '/users/u2', { ...ok, quietHours: { start: '25:00', end: '07:00' } })).status, 400);
  assert.equal((await s.call('PUT', '/users/u2', { ...ok, marketingCapPerDay: -1 })).status, 400);
  assert.equal((await s.call('GET', '/users/u2')).status, 200);
  assert.equal((await s.call('GET', '/users/zzz')).status, 404);
  s.close();
});

test('campaign needs a dedupe key and answers 202', async () => {
  const s = await start();
  const c = { dedupeKey: 'spring', category: 'promo', title: 'Sale', body: 'Today' };
  assert.equal((await s.call('POST', '/campaigns', c)).status, 202);
  assert.equal((await s.call('POST', '/campaigns', c)).status, 200, 'the same again is a retry');
  assert.equal((await s.call('POST', '/campaigns', { ...c, title: 'Other' })).status, 409);
  assert.equal((await s.call('POST', '/campaigns', { ...c, dedupeKey: undefined })).status, 400);
  assert.equal((await s.call('GET', '/campaigns/not-a-uuid')).status, 404);
  s.close();
});

test('NUL characters are a 400, not a database error (Postgres text cannot hold them)', async () => {
  const s = await start();
  const nul = 'a\u0000b';
  for (const field of ['dedupeKey', 'title', 'body', 'userId', 'category']) {
    assert.equal((await s.call('POST', '/notifications', { ...note, [field]: nul })).status, 400, field);
  }
  assert.equal((await s.call('POST', '/campaigns', { dedupeKey: 'c', category: 'promo', title: nul, body: 'b' })).status, 400);
  const ok = { timeZone: 'UTC', deviceToken: 'abc' };
  assert.equal((await s.call('PUT', '/users/u3', { ...ok, deviceToken: nul })).status, 400);
  assert.equal((await s.call('PUT', '/users/u3', { ...ok, optOut: [nul] })).status, 400);
  assert.equal((await s.call('PUT', '/users/u3', { ...ok, quietHours: { start: ['22:00'], end: '07:00' } })).status, 400, 'a list is not a time string');
  s.close();
});
