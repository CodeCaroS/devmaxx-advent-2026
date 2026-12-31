import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Event } from '../src/engine.ts';
import { openExchange } from '../src/exchange.ts';
import { createApp } from '../src/server.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'exchange-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'journal');
}
async function fill(path: string, orders = 30) {
  const exchange = await openExchange(path);
  await exchange.run({ type: 'list', symbol: 'X', reference: 100 });
  for (const account of ['ann', 'bob']) await exchange.run({ type: 'deposit', id: 'd', account, cash: 1e6, symbol: 'X', shares: 1000 });
  await exchange.run({ type: 'open', symbol: 'X' });
  await Promise.all(Array.from({ length: orders }, (_, i) => exchange.run({ type: 'place', id: `o${i}`, account: i % 2 ? 'ann' : 'bob', symbol: 'X', side: i % 3 ? 'buy' : 'sell', quantity: 1 + (i % 7), price: 95 + (i * 7) % 11 })));
  return exchange;
}

test('after a restart everything is exactly as before', async (t) => {
  const path = await folder(t);
  const exchange = await fill(path, 500);
  const before = exchange.engine.dump();
  await exchange.close();
  const again = await openExchange(path);
  assert.equal(again.engine.dump(), before);
  assert.equal((await again.run({ type: 'place', id: 'o3', account: 'ann', symbol: 'X', side: 'sell', quantity: 4, price: 95 + 21 % 11 })).repeated, true, 'also what was seen before');
  await again.close();
});

test('the power fails at any byte of the last entry: the torn entry goes, all before it stay', async (t) => {
  const path = await folder(t);
  await (await fill(path)).close();
  const whole = await readFile(path);
  const start = whole.lastIndexOf(10, whole.length - 2) + 1;
  for (let cut = start; cut <= whole.length; cut += 7) {
    const copy = `${path}-${cut}`;
    await copyFile(path, copy);
    await truncate(copy, cut);
    const exchange = await openExchange(copy);
    assert.equal(exchange.engine.count(), 33 + (cut === whole.length ? 1 : 0));
    await exchange.run({ type: 'deposit', id: 'new', account: 'ann', cash: 1 });
    const dump = exchange.engine.dump();
    await exchange.close();
    const again = await openExchange(copy);
    assert.equal(again.engine.dump(), dump, 'and writing goes on cleanly behind it');
    await again.close();
  }
});

test('damage in the middle: no start with wrong balances', async (t) => {
  const path = await folder(t);
  await (await fill(path)).close();
  const data = await readFile(path);
  data[Math.floor(data.length / 2)] ^= 1;
  await writeFile(path, data);
  await assert.rejects(openExchange(path), /damaged at byte/);
  assert.equal((await readFile(path)).length, data.length, 'nothing is cut off');
});

test('the feed: picture plus changes gives the book, from whatever moment on', async (t) => {
  const exchange = await fill(await folder(t));
  t.after(() => exchange.close());
  const copies: { book: Map<string, number>; position: number }[] = [];
  const watch = async () => {
    const copy = { book: new Map<string, number>(), position: -1 };
    copies.push(copy);
    const set = (side: string, l: { price: number; quantity: number }) => (l.quantity ? copy.book.set(`${side}${l.price}`, l.quantity) : copy.book.delete(`${side}${l.price}`));
    await exchange.follow('X', (position, share) => {
      copy.position = position;
      for (const side of ['buy', 'sell'] as const) share[side].forEach((l) => set(side, l));
    }, (position, events: Event[]) => {
      assert.ok(position > copy.position);
      copy.position = position;
      for (const e of events) if ('level' in e) set(e.level.side, e.level);
    });
  };
  const work: Promise<unknown>[] = [];
  for (let i = 0; i < 400; i++) {
    if (i % 40 === 0) work.push(watch());
    work.push(exchange.run({ type: 'place', id: `f${i}`, account: i % 2 ? 'ann' : 'bob', symbol: 'X', side: i % 3 ? 'sell' : 'buy', quantity: 1 + (i % 5), price: 90 + (i * 13) % 21 }).catch(() => {}));
    if (i % 10 === 0) await sleep(0);
  }
  await Promise.all(work);
  const { buy, sell } = exchange.engine.share('X', 1000)!;
  const truth = new Map([...buy.map((l) => [`buy${l.price}`, l.quantity] as const), ...sell.map((l) => [`sell${l.price}`, l.quantity] as const)]);
  assert.equal(copies.length, 10);
  for (const copy of copies) assert.deepEqual(copy.book, truth);
});

test('the disk refuses: no confirmation, and nothing more is accepted', async (t) => {
  const path = await folder(t);
  await (await openExchange(path)).close();
  let failed = 0;
  const exchange = await openExchange(path, () => failed++);
  const probe = await open(path);
  const kind = Object.getPrototypeOf(probe);
  await probe.close();
  t.mock.method(kind, 'datasync', () => Promise.reject(new Error('ENOSPC')));
  await assert.rejects(exchange.run({ type: 'list', symbol: 'X', reference: 1 }), /ENOSPC/);
  await assert.rejects(exchange.read((e) => e.count()), /ENOSPC/);
  await assert.rejects(exchange.run({ type: 'list', symbol: 'Y', reference: 1 }), /ENOSPC/);
  assert.equal(failed, 1);
  await exchange.close();
});

test('killed at full load, five times: every confirmed order is still there', async (t) => {
  const path = await folder(t);
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const base = `http://127.0.0.1:${port}`;
  const admin = (url: string, body: object) => fetch(base + url, { method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const begin = async () => {
    const child = spawn(process.execPath, ['src/main.ts'], { env: { ...process.env, ADMIN_TOKEN: 'secret', JOURNAL: path, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'ignore', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    for (let i = 0; !(await fetch(`${base}/health`).then((r) => r.ok, () => false)); await sleep(30)) if (i++ > 200) throw new Error('Does not start');
    return child;
  };
  let child = await begin();
  await admin('/admin/shares', { symbol: 'X', reference: 100 });
  for (const account of ['ann', 'bob', 'cat']) await admin('/admin/deposits', { id: 'd', account, cash: 1e9, symbol: 'X', shares: 1e6 });
  await admin('/admin/shares/X/open', {});

  const confirmed = new Map<string, { id: number; account: string }>();
  let n = 0;
  for (let round = 0; round < 5; round++) {
    let running = true;
    const traders = Array.from({ length: 20 }, async (_, i) => {
      const account = ['ann', 'bob', 'cat'][i % 3];
      while (running) {
        const id = `k${n++}`;
        const res = await fetch(`${base}/orders`, { method: 'POST', headers: { 'x-account': account, 'content-type': 'application/json' }, body: JSON.stringify({ id, symbol: 'X', side: n % 2 ? 'buy' : 'sell', quantity: 1 + (n % 9), price: 95 + (n % 11) }) }).catch(() => null);
        const body = (await res?.json().catch(() => null)) as any;
        if (res?.status === 201 && body) confirmed.set(id, { id: body.id, account });
        else if (!res) break;
      }
    });
    await sleep(250);
    child.kill('SIGKILL');
    await once(child, 'exit');
    running = false;
    await Promise.all(traders);
    child = await begin();
  }
  assert.ok(confirmed.size > 200, `${confirmed.size}`);
  for (const [, { id, account }] of confirmed) assert.equal((await fetch(`${base}/orders/${id}`, { headers: { 'x-account': account } })).status, 200);
  const totals = (await (await fetch(`${base}/admin/totals`, { headers: { authorization: 'Bearer secret' } })).json()) as any;
  assert.deepEqual(totals, { cash: 3e9, shares: { X: 3e6 }, wrong: 0 });
});

test('HTTP: rules, rights and nonsense', async (t) => {
  const exchange = await openExchange(await folder(t));
  const server = createApp(exchange, { adminToken: 'secret' }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => (server.closeAllConnections(), server.close(), await exchange.close()));
  const call = async (method: string, path: string, body?: object, headers: Record<string, string> = { 'x-account': 'ann' }) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, headers: { ...headers, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const secret = { authorization: 'Bearer secret' };
  assert.equal((await call('POST', '/admin/shares', { symbol: 'X', reference: 100 })).status, 401);
  assert.equal((await call('POST', '/admin/shares', { symbol: 'X', reference: 100 }, secret)).status, 204);
  assert.equal((await call('POST', '/admin/shares', { symbol: 'X', reference: 100 }, secret)).status, 409);
  const order = { id: 'one', symbol: 'X', side: 'buy', quantity: 2, price: 100 };
  assert.equal((await call('POST', '/orders', order)).status, 404, 'no account yet');
  for (const id of ['d1', 'd1']) assert.equal((await call('POST', '/admin/deposits', { id, account: 'ann', cash: 1000 }, secret)).status, 204);
  assert.equal((await call('GET', '/account')).body.cash, 1000, 'paid in once');
  for (const bad of [{ quantity: 0 }, { quantity: 1.5 }, { price: 0 }, { price: '100' }, { price: 1e8 }, { side: 'both' }, { symbol: 'x' }, { id: '' }, { now: 1 }]) assert.equal((await call('POST', '/orders', { ...order, ...bad })).status, 400, JSON.stringify(bad));
  const placed = await call('POST', '/orders', order);
  assert.deepEqual([placed.status, placed.body.status], [201, 'open']);
  const repeated = await call('POST', '/orders', order);
  assert.deepEqual([repeated.status, repeated.body.id], [200, placed.body.id]);
  assert.equal((await call('POST', '/orders', { ...order, id: 'two', quantity: 9 })).status, 409, 'not enough money');
  assert.equal((await call('GET', `/orders/${placed.body.id}`, undefined, { 'x-account': 'bob' })).status, 404);
  assert.equal((await call('DELETE', `/orders/${placed.body.id}`, undefined, { 'x-account': 'bob' })).status, 404);
  assert.equal((await call('DELETE', `/orders/${placed.body.id}`)).body.status, 'cancelled');
  assert.equal((await call('GET', '/shares/Y')).status, 404);
  assert.equal((await call('GET', '/shares/Y/feed')).status, 404);
  assert.equal((await call('POST', '/admin/shares/X/open', {}, secret)).body.phase, 'open');
});
