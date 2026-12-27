import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createPastes, type Blobs, type Row, type Rows } from '../src/pastes.ts';
import { createApp, MAX_BYTES } from '../src/server.ts';

function fakes() {
  const table = new Map<string, Row>();
  const objects = new Map<string, Buffer>();
  const calls = { gets: 0 };
  const rows: Rows = {
    insert: async (row) => (table.has(row.id) ? false : (table.set(row.id, row), true)),
    find: async (id) => table.get(id) ?? null,
    remove: async (id) => void table.delete(id),
    expired: async (now, limit) => [...table.values()].filter((r) => r.expiresAt <= now).slice(0, limit).map((r) => r.id),
  };
  const blobs: Blobs = {
    put: async (key, body) => void objects.set(key, body),
    get: async (key) => (calls.gets++, objects.get(key) ?? null),
    remove: async (key) => void objects.delete(key),
  };
  return { table, objects, calls, rows, blobs };
}

const day = 86_400_000;

function setup(options: { newId?: () => string; hotBytes?: number; purge?: (id: string) => Promise<void> } = {}) {
  let clock = Date.parse('2026-12-04T12:00:00Z');
  const f = fakes();
  const pastes = createPastes({ ...f, lifetimeMs: 365 * day, hotBytes: options.hotBytes ?? 1000, now: () => new Date(clock), newId: options.newId, purge: options.purge, purgePauseMs: 1 });
  return { ...f, pastes, tick: (ms: number) => (clock += ms), now: () => clock };
}

test('stores the row in the database and the text in object storage', async () => {
  const { pastes, table, objects } = setup();
  const { id, expiresAt, deleteToken } = await pastes.create(Buffer.from('hello'));
  assert.ok(deleteToken.length >= 32);
  assert.notEqual(table.get(id)?.deleteTokenHash, deleteToken, 'only the hash is stored');
  assert.match(id, /^[0-9A-Za-z]{12}$/);
  assert.equal(table.get(id)?.size, 5);
  assert.equal(objects.get(id)?.toString(), 'hello');
  assert.equal(expiresAt.toISOString(), '2027-12-04T12:00:00.000Z');
});

test('a taken id is never overwritten', async () => {
  const ids = ['AAAAAAAAAAAA', 'AAAAAAAAAAAA', 'BBBBBBBBBBBB'];
  const { pastes, objects } = setup({ newId: () => ids.shift()! });
  await pastes.create(Buffer.from('first'));
  const second = await pastes.create(Buffer.from('second'));
  assert.equal(second.id, 'BBBBBBBBBBBB');
  assert.equal(objects.get('AAAAAAAAAAAA')?.toString(), 'first');
});

test('a failed upload leaves no row behind', async () => {
  const f = setup();
  f.blobs.put = async () => {
    throw new Error('storage down');
  };
  await assert.rejects(f.pastes.create(Buffer.from('x')), /storage down/);
  assert.equal(f.table.size, 0);
});

test('a viral paste costs one storage read', async () => {
  const { pastes, calls } = setup();
  const { id } = await pastes.create(Buffer.from('viral'));
  const reads = await Promise.all(Array.from({ length: 100 }, () => pastes.read(id)));
  assert.ok(reads.every((r) => r?.text.toString() === 'viral'));
  assert.equal(calls.gets, 1);
  assert.equal((await pastes.read(id))?.hot, true);
});

test('memory for hot pastes stays within its limit, big pastes are not kept', async () => {
  const { pastes, calls } = setup({ hotBytes: 1000 });
  const a = await pastes.create(Buffer.alloc(90, 'a'));
  const b = await pastes.create(Buffer.alloc(90, 'b'));
  const big = await pastes.create(Buffer.alloc(500, 'c'));
  await pastes.read(big.id);
  await pastes.read(big.id);
  assert.equal(calls.gets, 2, 'over a tenth of the memory: read from storage each time');
  for (let i = 0; i < 12; i++) await pastes.read((await pastes.create(Buffer.alloc(90, 'x'))).id);
  calls.gets = 0;
  await pastes.read(a.id);
  await pastes.read(b.id);
  assert.equal(calls.gets, 2, 'old entries were pushed out');
});

test('expired pastes are gone for readers and cleaned up', async () => {
  const { pastes, table, objects, tick } = setup();
  const { id } = await pastes.create(Buffer.from('old'));
  await pastes.read(id);
  tick(365 * day);
  assert.equal(await pastes.read(id), null);
  assert.equal(await pastes.removeExpired(), 1);
  assert.equal(table.size, 0);
  assert.equal(objects.size, 0);
});

test('HTTP: create, read with long-lived cache headers, reject bad input', async (t) => {
  const { pastes } = setup();
  const server = createApp(pastes, 'https://paste.test', () => Date.parse('2026-12-04T12:00:00Z'));
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const created = await fetch(`${origin}/pastes`, { method: 'POST', body: 'line 1\n<script>alert(1)</script>' });
  assert.equal(created.status, 201);
  const { id, url } = await created.json();
  assert.equal(url, `https://paste.test/${id}`);

  const read = await fetch(`${origin}/${id}`);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(read.headers.get('cache-control'), `public, s-maxage=${365 * 86_400}, max-age=60`);
  assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await read.text(), 'line 1\n<script>alert(1)</script>');

  assert.equal((await fetch(`${origin}/${id}`, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(`${origin}/pastes`, { method: 'POST', body: '' })).status, 400);
  assert.equal((await fetch(`${origin}/pastes`, { method: 'POST', body: Buffer.alloc(MAX_BYTES + 1) })).status, 413);
  assert.equal((await fetch(`${origin}/pastes`, { method: 'POST', body: Buffer.alloc(MAX_BYTES) })).status, 201);
  assert.equal((await fetch(`${origin}/ZZZZZZZZZZZZ`)).status, 404);
  assert.equal((await fetch(`${origin}/short`)).status, 404);
  assert.equal((await fetch(`${origin}/AAAAAAAA`)).status, 404, 'old 8-character ids are too easy to guess');
  assert.equal((await fetch(`${origin}/${id}`, { method: 'PUT' })).status, 405);
  const gone = await fetch(`${origin}/ZZZZZZZZZZZZ`);
  assert.equal(gone.headers.get('cache-control'), 'public, max-age=60');
});

test('owner delete: needs the token, removes everything and purges the CDN', async () => {
  const purged: string[] = [];
  const { pastes, table, objects } = setup({ purge: async (id) => void purged.push(id) });
  const { id, deleteToken } = await pastes.create(Buffer.from('password=hunter2'));
  await pastes.read(id); // now also in app memory
  assert.equal(await pastes.delete(id, 'wrong'), 'forbidden');
  assert.equal(await pastes.delete(id, deleteToken), 'deleted');
  assert.equal(table.size, 0);
  assert.equal(objects.size, 0);
  assert.equal(await pastes.read(id), null, 'not served from app memory');
  assert.deepEqual(purged, [id]);
  assert.equal(await pastes.delete(id, deleteToken), 'missing');
});

test('a read that overlaps a delete does not bring the paste back', async () => {
  const f = setup();
  const { id, deleteToken } = await f.pastes.create(Buffer.from('secret'));
  const get = f.blobs.get;
  let release!: () => void;
  f.blobs.get = async (key) => {
    const text = await get(key); // fetched before the delete ...
    await new Promise<void>((r) => (release = r));
    return text;
  };
  const reading = f.pastes.read(id);
  await new Promise((r) => setTimeout(r, 0));
  await f.pastes.delete(id, deleteToken); // ... deleted while the read is still running
  release();
  assert.equal(await reading, null);
  f.blobs.get = get;
  assert.equal(await f.pastes.read(id), null);
});

test('a failing purge is not hidden: nobody can read the paste, and the owner can delete again', async () => {
  let calls = 0;
  let down = true;
  const { pastes, table } = setup({
    purge: async () => {
      calls++;
      if (down) throw new Error('cdn down');
    },
  });
  const { id, deleteToken } = await pastes.create(Buffer.from('x'));
  await assert.rejects(pastes.delete(id, deleteToken), /cdn down/);
  assert.equal(calls, 3);
  assert.equal(pastes.stats.purgeFailures, 1);
  assert.equal(await pastes.read(id), null);
  down = false;
  assert.equal(await pastes.delete(id, deleteToken), 'deleted');
  assert.equal(calls, 4);
  assert.equal(table.size, 0);
});

test('one cleanup removes everything that expired, not only the first batch', async () => {
  const { pastes, table, tick } = setup();
  for (let i = 0; i < 25; i++) await pastes.create(Buffer.from(`${i}`));
  tick(365 * day);
  await pastes.create(Buffer.from('new'));
  assert.equal(await pastes.removeExpired(10), 25);
  assert.equal(table.size, 1);
});

test('HTTP delete: 401 without token, 403 with a wrong one, 204 with the right one', async (t) => {
  const { pastes } = setup();
  const server = createApp(pastes, 'https://paste.test');
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { id, deleteToken } = await (await fetch(`${origin}/pastes`, { method: 'POST', body: 'leak' })).json();
  const del = (auth?: string) => fetch(`${origin}/${id}`, { method: 'DELETE', headers: auth ? { authorization: auth } : {} });
  assert.equal((await del()).status, 401);
  assert.equal((await del('Bearer wrong')).status, 403);
  assert.equal((await del(`bearer ${deleteToken}`)).status, 204, 'the scheme name is case-insensitive');
  assert.equal((await fetch(`${origin}/${id}`)).status, 404);
});

test('an upload that times out after landing leaves no object behind', async () => {
  const f = setup();
  const put = f.blobs.put;
  f.blobs.put = async (key, body) => {
    await put(key, body);
    throw new Error('request timed out');
  };
  await assert.rejects(f.pastes.create(Buffer.from('x')), /timed out/);
  assert.equal(f.table.size, 0);
  assert.equal(f.objects.size, 0);
});

test('a delete that fails in storage still stops serving from app memory', async () => {
  const f = setup();
  const { id, deleteToken } = await f.pastes.create(Buffer.from('secret'));
  await f.pastes.read(id); // now in app memory
  f.blobs.remove = async () => {
    throw new Error('storage down');
  };
  await assert.rejects(f.pastes.delete(id, deleteToken), /storage down/);
  assert.equal(await f.pastes.read(id), null);
});

test('a deleted id does not stay marked forever: a new paste with it can be read', async () => {
  const f = setup({ newId: () => 'AAAAAAAAAAAA' });
  const first = await f.pastes.create(Buffer.from('first'));
  await f.pastes.delete(first.id, first.deleteToken);
  const second = await f.pastes.create(Buffer.from('second'));
  assert.equal((await f.pastes.read(second.id))?.text.toString(), 'second');
});

test('after a delete overlapped by a read, the id is unmarked once that read ends', async () => {
  const f = setup({ newId: () => 'AAAAAAAAAAAA' });
  const { id, deleteToken } = await f.pastes.create(Buffer.from('old'));
  const get = f.blobs.get;
  let release!: () => void;
  f.blobs.get = async (key) => {
    const text = await get(key);
    await new Promise<void>((r) => (release = r));
    return text;
  };
  const reading = f.pastes.read(id);
  await new Promise((r) => setTimeout(r, 0));
  await f.pastes.delete(id, deleteToken);
  f.blobs.get = get;
  await f.pastes.create(Buffer.from('new'));
  release();
  assert.equal(await reading, null, 'the old read still sees the delete');
  assert.equal((await f.pastes.read(id))?.text.toString(), 'new');
});
