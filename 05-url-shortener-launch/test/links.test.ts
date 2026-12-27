import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createLinks, type Database, type Store } from '../src/links.ts';
import { createApp, drain } from '../src/server.ts';

function fakes() {
  const rows = new Map<string, { url: string; clicks: number }>();
  const kv = new Map<string, string>();
  const calls = { find: 0, addClicks: 0 };
  const batches = new Set<string>();
  let dbDown = false;
  let applyThenFail = false;
  const db: Database = {
    insert: async (code, url) => (rows.has(code) ? false : (rows.set(code, { url, clicks: 0 }), true)),
    find: async (code) => (calls.find++, rows.get(code)?.url ?? null),
    addClicks: async (batchId, counts) => {
      calls.addClicks++;
      if (dbDown) throw new Error('db down');
      if (!batches.has(batchId)) {
        batches.add(batchId);
        for (const [code, n] of counts) rows.get(code)!.clicks += n;
      }
      if (applyThenFail) {
        applyThenFail = false;
        throw new Error('timeout'); // applied, but the answer never arrived
      }
    },
    clicks: async (code) => rows.get(code)?.clicks ?? null,
  };
  const cache: Store = {
    get: async (key) => kv.get(key) ?? null,
    set: async (key, value) => kv.set(key, value),
    del: async (key) => kv.delete(key),
  };
  return { rows, kv, calls, db, cache, setDbDown: (v: boolean) => (dbDown = v), applyThenFail: () => (applyThenFail = true) };
}

const setup = (cache?: Store) => {
  const f = fakes();
  const links = createLinks({ db: f.db, cache: cache ?? f.cache, linkTtlMs: 1000, missTtlMs: 1000 });
  return { ...f, links };
};

test('a launch spike on one link reads the database once', async () => {
  const { links, calls } = setup();
  const code = await links.create('https://example.com/launch');
  const results = await Promise.all(Array.from({ length: 1000 }, () => links.visit(code)));
  assert.ok(results.every((url) => url === 'https://example.com/launch'));
  assert.equal(calls.find, 1);
  assert.equal(links.stats.cacheHits, 0, 'all joined the one load');
  await links.visit(code);
  assert.equal(links.stats.cacheHits, 1);
});

test('every click is counted, written in one statement per flush', async () => {
  const { links, rows, calls } = setup();
  const a = await links.create('https://a.example/');
  const b = await links.create('https://b.example/');
  for (let i = 0; i < 500; i++) await links.visit(i % 5 ? a : b);
  assert.equal(await links.clicks(a), 400, 'pending clicks are already visible');
  assert.equal(await links.flush(), 500);
  assert.equal(calls.addClicks, 1);
  assert.equal(rows.get(a)?.clicks, 400);
  assert.equal(rows.get(b)?.clicks, 100);
  assert.equal(await links.flush(), 0);
  assert.equal(calls.addClicks, 1, 'nothing to write, no statement');
});

test('clicks survive a failed flush', async () => {
  const { links, rows, setDbDown } = setup();
  const a = await links.create('https://a.example/');
  await links.visit(a);
  await links.visit(a);
  setDbDown(true);
  await assert.rejects(links.flush(), /db down/);
  await links.visit(a);
  setDbDown(false);
  assert.equal(await links.flush(), 3);
  assert.equal(rows.get(a)?.clicks, 3);
});

test('unknown codes are remembered briefly and not counted', async () => {
  const { links, calls } = setup();
  assert.equal(await links.visit('AAAAAAA'), null);
  assert.equal(await links.visit('AAAAAAA'), null);
  assert.equal(calls.find, 1);
  assert.equal(links.pendingClicks(), 0);
});

test('a new link is reachable even if its code was looked up before', async () => {
  const codes = ['XXXXXXX'];
  const f = fakes();
  const links = createLinks({ db: f.db, cache: f.cache, linkTtlMs: 1000, missTtlMs: 1000, newCode: () => codes.shift()! });
  assert.equal(await links.visit('XXXXXXX'), null); // "unknown" is now cached
  await links.create('https://late.example/');
  assert.equal(await links.visit('XXXXXXX'), 'https://late.example/');
});

test('without a working cache, redirects come from the database', async () => {
  const broken: Store = { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')), del: () => Promise.reject(new Error('down')) };
  const { links } = setup(broken);
  const code = await links.create('https://example.com/');
  assert.equal(await links.visit(code), 'https://example.com/');
  assert.ok(links.stats.cacheErrors >= 2);
});

test('HTTP: create, 302 with no-store, counts, rejects bad input', async (t) => {
  const { links } = setup();
  const server = createApp(links, 'https://sho.rt');
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: string, type = 'application/json') =>
    fetch(`${origin}/api/links`, { method: 'POST', headers: { 'content-type': type }, body });

  const created = await post('{"url":"https://example.com/a?b=1"}');
  assert.equal(created.status, 201);
  const { code, shortUrl } = await created.json();
  assert.equal(shortUrl, `https://sho.rt/${code}`);
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${origin}/${code}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://example.com/a?b=1');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await (await fetch(`${origin}/api/links/${code}`)).json()).clicks, 3);
  for (const body of ['{"url":"javascript:alert(1)"}', '{"url":42}', 'nope', `{"url":"https://e.com/${'x'.repeat(3000)}"}`]) {
    assert.equal((await post(body)).status, 400, body.slice(0, 20));
  }
  assert.equal((await post('{"url":"https://e.com"}', 'text/plain')).status, 400);
  assert.equal((await fetch(`${origin}/ZZZZZZZ`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${origin}/api/links/ZZZZZZZ`)).status, 404);
});

test('a write that timed out but was applied is not counted twice', async () => {
  const { links, rows, applyThenFail } = setup();
  const a = await links.create('https://a.example/');
  for (let i = 0; i < 10; i++) await links.visit(a);
  applyThenFail();
  await assert.rejects(links.flush(), /timeout/);
  await links.visit(a);
  assert.equal(await links.flush(), 11);
  assert.equal(rows.get(a)?.clicks, 11, 'not 21');
});

test('overlapping flushes do not lose a batch', async () => {
  const f = fakes();
  const links = createLinks({ db: f.db, cache: f.cache, linkTtlMs: 1000, missTtlMs: 1000 });
  const a = await links.create('https://a.example/');
  const add = f.db.addClicks;
  let release!: () => void;
  let first = true;
  f.db.addClicks = async (id, counts) => {
    if (first) {
      first = false;
      await new Promise<void>((r) => (release = r)); // the first write hangs
    }
    return add(id, counts);
  };
  await links.visit(a);
  const slow = links.flush();
  await links.visit(a);
  const second = links.flush(); // timer fires again while the first still runs
  release();
  await Promise.all([slow, second]);
  await links.flush();
  assert.equal(f.rows.get(a)?.clicks, 2);
  assert.equal(links.pendingClicks(), 0);
});

test('a taken short code is retried with a new one', async () => {
  const codes = ['AAAAAAA', 'AAAAAAA', 'BBBBBBB'];
  const f = fakes();
  const links = createLinks({ db: f.db, cache: f.cache, linkTtlMs: 1000, missTtlMs: 1000, newCode: () => codes.shift()! });
  assert.equal(await links.create('https://first.example/'), 'AAAAAAA');
  assert.equal(await links.create('https://second.example/'), 'BBBBBBB');
  assert.equal(await links.visit('AAAAAAA'), 'https://first.example/', 'the first link is not overwritten');
  const stuck = createLinks({ db: f.db, cache: f.cache, linkTtlMs: 1000, missTtlMs: 1000, newCode: () => 'AAAAAAA' });
  await assert.rejects(stuck.create('https://third.example/'), /No free short code/);
});

async function listen(links: ReturnType<typeof setup>['links']) {
  const server = createApp(links, 'https://sho.rt', ['127.0.0.1:8080']);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('HTTP: no links that disguise or hide their target', async (t) => {
  const { server, origin } = await listen(setup().links);
  t.after(() => server.close());
  const post = (url: string) =>
    fetch(`${origin}/api/links`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  for (const url of [
    'https://bank.example@evil.example/login', // looks like the bank
    'https://user:pw@example.com/',
    'https://sho.rt/AAAAAAA', // a short link to a short link
    'https://SHO.rt./AAAAAAA', // the same address, only written differently
    'http://127.0.0.1:8080/AAAAAAA', // another address of this service
    'https://SHO.RT:443/x',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com/',
  ]) {
    assert.equal((await post(url)).status, 400, url);
  }
  assert.equal((await post('https://example.com/@user')).status, 201, 'an @ in the path is fine');
});

test('HTTP: a body split inside a character keeps the character', async (t) => {
  const { server, origin } = await listen(setup().links);
  t.after(() => server.close());
  const body = Buffer.from(JSON.stringify({ url: 'https://example.com/größe' }));
  const cut = body.indexOf(Buffer.from('ö')) + 1; // between the two bytes of ö
  const req = request(`${origin}/api/links`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  req.write(body.subarray(0, cut));
  await new Promise((resolve) => setTimeout(resolve, 50));
  req.end(body.subarray(cut));
  const [res] = await once(req, 'response');
  let text = '';
  for await (const chunk of res) text += chunk;
  const { code } = JSON.parse(text);
  const target = await fetch(`${origin}/${code}`, { redirect: 'manual' });
  assert.equal(target.headers.get('location'), 'https://example.com/gr%C3%B6%C3%9Fe');
});

test('shutdown: running requests finish and are counted before the last flush', async () => {
  const f = fakes();
  const links = createLinks({ db: f.db, cache: f.cache, linkTtlMs: 1000, missTtlMs: 1000 });
  const code = await links.create('https://example.com/');
  const find = f.db.find;
  let release!: () => void;
  f.db.find = async (c) => (await new Promise<void>((r) => (release = r)), find(c)); // a slow lookup
  const { server, origin } = await listen(links);
  const agent = new Agent({ keepAlive: true }); // like nginx: the connection stays open
  const idle = await fetch(`${origin}/stats`); // a second, idle keep-alive connection
  await idle.arrayBuffer();
  const pending = new Promise<number>((resolve) =>
    request(`${origin}/${code}`, { agent }, (res) => (res.resume(), resolve(res.statusCode!))).end(),
  );
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  const drained = drain(server, 5000);
  release();
  assert.equal(await pending, 302);
  await drained; // resolves although both clients would keep their connections
  assert.equal(await links.flush(), 1);
  agent.destroy();
});
