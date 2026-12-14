import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp, drain, loadAssets } from '../src/server.ts';
import { createSuggest, type Database, type TermRow } from '../src/suggest.ts';
import { createBlocklist } from '../src/text.ts';

const assets = loadAssets(fileURLToPath(new URL('../public', import.meta.url)));

async function start(rows: TermRow[], build = true) {
  const writes: Map<string, number>[] = [];
  const db: Database = {
    loadTerms: async (min, after) => rows.filter((r) => r.hits >= min && r.term > after),
    addSearches: async (counts) => void writes.push(counts),
  };
  const service = createSuggest({ db, blocklist: () => createBlocklist([]), minHits: 5, halfLifeMs: 1e9 });
  if (build) await service.rebuild();
  const server = createApp(service, assets, { cacheSeconds: 10, sharedPrefixLength: 3 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, writes, service, stop: () => drain(server, 100) };
}
const row = (term: string, hits = 10): TermRow => ({ term, hits, score: hits, scoredAt: Date.now() });

test('suggest: JSON, caching headers by prefix length, ETag and 304', async (t) => {
  const s = await start([row('münchen wetter', 30), row('münchen hotel', 20), row('mutter', 5)]);
  t.after(s.stop);

  const short = await fetch(`${s.base}/api/suggest?q=${encodeURIComponent('Mü')}`);
  assert.equal(short.status, 200);
  assert.deepEqual(await short.json(), { prefix: 'mu', suggestions: ['münchen wetter', 'münchen hotel', 'mutter'] });
  assert.equal(short.headers.get('cache-control'), 'public, max-age=10, s-maxage=10');
  assert.match(short.headers.get('content-type')!, /^application\/json/);
  assert.equal(short.headers.get('x-content-type-options'), 'nosniff');

  const long = await fetch(`${s.base}/api/suggest?q=m%C3%BCnchen%20w`);
  assert.deepEqual((await long.json()).suggestions, ['münchen wetter']);
  assert.equal(long.headers.get('cache-control'), 'private, max-age=10'); // nginx does not store this one

  const etag = short.headers.get('etag')!;
  const again = await fetch(`${s.base}/api/suggest?q=M%C3%BC`, { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal((await again.text()), '');
  const other = await fetch(`${s.base}/api/suggest?q=mut`, { headers: { 'if-none-match': etag } });
  assert.equal(other.status, 200);
});

test('suggest: validation, empty query, 503 before the first index', async (t) => {
  const s = await start([row('wetter')]);
  t.after(s.stop);
  assert.equal((await fetch(`${s.base}/api/suggest`)).status, 400);
  assert.equal((await fetch(`${s.base}/api/suggest?q=${'a'.repeat(65)}`)).status, 400);
  assert.equal((await fetch(`${s.base}/api/suggest?q=${'a'.repeat(64)}`)).status, 200);
  assert.deepEqual(await (await fetch(`${s.base}/api/suggest?q=`)).json(), { prefix: '', suggestions: [] });
  assert.deepEqual((await (await fetch(`${s.base}/api/suggest?q=%00%ff%C3`)).json()).suggestions, []); // junk bytes, no crash
  assert.equal((await fetch(`${s.base}/api/suggest`, { method: 'POST' })).status, 405);

  const cold = await start([], false);
  t.after(cold.stop);
  const res = await fetch(`${cold.base}/api/suggest?q=a`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '2');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${cold.base}/healthz`)).status, 503);
  await cold.service.rebuild();
  assert.equal((await fetch(`${cold.base}/healthz`)).status, 200);
});

test('suggest: markup in a stored term stays data', async (t) => {
  const evil = '<script>alert(1)</script> & "quote"';
  const s = await start([row(evil)]);
  t.after(s.stop);
  const res = await fetch(`${s.base}/api/suggest?q=%3Cscr`);
  const text = await res.text();
  assert.ok(!/[<>&]/.test(text), text);
  assert.deepEqual(JSON.parse(text).suggestions, [evil.toLowerCase()]);
});

test('POST /api/searches: 204, batching, validation, size limit', async (t) => {
  const s = await start([]);
  t.after(s.stop);
  const post = (body: string, type = 'application/json') => fetch(`${s.base}/api/searches`, { method: 'POST', headers: { 'content-type': type }, body });
  assert.equal((await post('{"q":"Wetter Köln"}')).status, 204);
  assert.equal((await post('{"q":"casino"}')).status, 204); // rejected terms look the same from outside
  assert.equal((await post('{"q":"max@example.com"}')).status, 204);
  assert.equal((await post('{"q":1}')).status, 400);
  assert.equal((await post('not json')).status, 400);
  assert.equal((await post('{"q":"x"}', 'text/plain')).status, 400);
  assert.equal((await post(JSON.stringify({ q: 'a'.repeat(65) }))).status, 400);
  assert.equal((await post(JSON.stringify({ q: 'a'.repeat(5000) }))).status, 413);
  assert.equal((await fetch(`${s.base}/api/searches`)).status, 405);
  assert.equal(s.service.pending(), 2); // the e-mail address was rejected; "casino" is kept because this test has no blocklist
  await s.service.flush();
  assert.deepEqual([...s.writes[0].keys()].sort(), ['casino', 'wetter köln']);
});

test('the page: three files, nothing else, with a strict content security policy', async (t) => {
  const s = await start([]);
  t.after(s.stop);
  const page = await fetch(`${s.base}/`);
  assert.match(page.headers.get('content-type')!, /text\/html/);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.ok((await page.text()).includes('role="combobox"'));
  assert.equal((await fetch(`${s.base}/app.js`)).status, 200);
  assert.equal((await fetch(`${s.base}/style.css`)).status, 200);
  assert.equal((await fetch(`${s.base}/package.json`)).status, 404);
  assert.equal((await fetch(`${s.base}/..%2fpackage.json`)).status, 404);
  const etag = page.headers.get('etag')!;
  assert.equal((await fetch(`${s.base}/`, { headers: { 'if-none-match': etag } })).status, 304);
});
