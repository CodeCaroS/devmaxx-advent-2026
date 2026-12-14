import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createIdSource } from '../src/lease.ts';
import { createMessages, shardIndex, type Message, type Shard } from '../src/messages.ts';
import { createApp, drain } from '../src/server.ts';
import { decode } from '../src/snowflake.ts';
import { fakeClock, memoryLeaseStore } from './fakes.ts';

function memoryShard() {
  const rows: Message[] = [];
  const shard: Shard & { rows: Message[]; down: boolean } = {
    rows,
    down: false,
    async insert(m) {
      if (shard.down) throw new Error('shard down');
      rows.push(m);
    },
    async page(channel, before, limit) {
      if (shard.down) throw new Error('shard down');
      return rows.filter((m) => m.channel === channel && (before === null || BigInt(m.id) < before)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1)).slice(0, limit);
    },
  };
  return shard;
}

async function setup() {
  const clock = fakeClock();
  const ids = createIdSource({ store: memoryLeaseStore(clock.now), clock, owner: 'test' });
  await ids.tick();
  const shards = [memoryShard(), memoryShard()];
  const server = createApp({ messages: createMessages({ shards, ids }), ids }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null, headers: res.headers };
  };
  const post = (path: string, body: unknown, type = 'application/json') => call(path, { method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { clock, shards, call, post, close: () => drain(server, 500) };
}

test('messages go to two shards and a channel page merges them in ID order, page by page', async (t) => {
  const s = await setup();
  t.after(s.close);
  const authors = Array.from({ length: 8 }, (_, i) => `user${i}`);
  const sent: string[] = [];
  for (let i = 0; i < 25; i++) {
    s.clock.advance(1);
    const res = await s.post('/messages', { channel: 'general', author: authors[i % authors.length], body: `message ${i}` });
    assert.equal(res.status, 201);
    assert.match(res.text, /"id":"\d+"/); // a string in the JSON text
    assert.equal(typeof res.json.id, 'string');
    sent.push(res.json.id);
  }
  assert.ok(s.shards[0].rows.length > 0 && s.shards[1].rows.length > 0, 'both shards hold messages');

  const seen: string[] = [];
  let cursor = '';
  for (let guard = 0; guard < 10; guard++) {
    const page = await s.call(`/channels/general/messages?limit=10${cursor}`);
    assert.equal(page.status, 200);
    seen.push(...page.json.messages.map((m: Message) => m.id));
    if (!page.json.next) break;
    cursor = `&before=${page.json.next}`;
  }
  assert.deepEqual(seen, sent.toReversed()); // newest first, nothing twice, nothing missing
  assert.ok((await s.call('/channels/other/messages')).json.messages.length === 0);
});

test('decode endpoint returns time, worker and sequence', async (t) => {
  const s = await setup();
  t.after(s.close);
  const { json } = await s.post('/messages', { channel: 'c', author: 'a', body: 'hi' });
  const d = await s.call(`/ids/${json.id}`);
  assert.equal(d.status, 200);
  assert.deepEqual(d.json, { id: json.id, ...decode(BigInt(json.id)) });
  assert.equal(d.json.iso, json.createdAt);
  assert.equal((await s.call('/ids/12abc')).status, 400);
  assert.equal((await s.call('/ids/9223372036854775808')).status, 400);
});

test('input is validated: names, body, limit, cursor, content type, size', async (t) => {
  const s = await setup();
  t.after(s.close);
  const ok = { channel: 'c', author: 'a', body: 'x' };
  for (const bad of [{ ...ok, channel: 'Bad Name' }, { ...ok, author: '' }, { ...ok, body: '' }, { ...ok, body: 'x'.repeat(2001) }, { ...ok, body: 5 }, [1], null]) {
    assert.equal((await s.post('/messages', bad)).status, 400, JSON.stringify(bad)?.slice(0, 40));
  }
  assert.equal((await s.post('/messages', 'not json')).status, 400);
  assert.equal((await s.post('/messages', ok, 'text/plain')).status, 400);
  assert.equal((await s.post('/messages', { ...ok, body: 'x'.repeat(5000) })).status, 413);
  for (const q of ['limit=0', 'limit=101', 'limit=x', 'before=abc', 'before=-1']) assert.equal((await s.call(`/channels/c/messages?${q}`)).status, 400, q);
  assert.equal((await s.call('/nothing')).status, 404);
  assert.equal((await s.post('/ids?count=1001', {})).status, 400);
});

test('a NUL character in the text is a 400: Postgres cannot store it, so it must not surface as a 503', async (t) => {
  const s = await setup();
  t.after(s.close);
  const res = await s.post('/messages', '{"channel":"c","author":"a","body":"a\\u0000b"}');
  assert.equal(res.status, 400);
  assert.equal(s.shards[0].rows.length + s.shards[1].rows.length, 0);
});

test('IDs of a batch are strings and distinct', async (t) => {
  const s = await setup();
  t.after(s.close);
  const { json } = await s.post('/ids?count=1000', {});
  assert.equal(new Set(json.ids).size, 1000);
  assert.ok(json.ids.every((id: unknown) => typeof id === 'string'));
});

test('no valid lease: 503 with retry-after, and not healthy', async (t) => {
  const s = await setup();
  t.after(s.close);
  assert.equal((await s.call('/healthz')).status, 200);
  s.clock.advance(20_000); // no renewal happened
  const res = await s.post('/messages', { channel: 'c', author: 'a', body: 'x' });
  assert.equal(res.status, 503);
  assert.equal(res.json.code, 'LEASE_EXPIRED');
  assert.equal(res.headers.get('retry-after'), '1');
  assert.equal((await s.call('/healthz')).status, 503);
});

test('a shard that is down gives 503 for its writes and for pages; the other shard keeps accepting writes', async (t) => {
  const s = await setup();
  t.after(s.close);
  t.mock.method(console, 'error', () => {}); // the service logs each failed write
  s.shards[1].down = true;
  const outcomes = new Set<number>();
  for (let i = 0; i < 10; i++) outcomes.add((await s.post('/messages', { channel: 'c', author: `user${i}`, body: 'x' })).status);
  assert.deepEqual([...outcomes].sort(), [201, 503]);
  assert.equal((await s.call('/channels/c/messages')).status, 503);
});

test('authors spread over the shards, and the choice never changes', () => {
  const counts = [0, 0];
  for (let i = 0; i < 2000; i++) counts[shardIndex(`user${i}`, 2)]++;
  assert.ok(counts.every((n) => n > 800), `${counts}`);
  assert.equal(shardIndex('alice', 2), shardIndex('alice', 2));
});
