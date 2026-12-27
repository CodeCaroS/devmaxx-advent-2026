import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createFakeWeb } from '../fake-web/web.ts';
import { createBodyStore } from '../src/bodies.ts';
import { loadConfig } from '../src/config.ts';
import { fetchUrl } from '../src/fetch.ts';
import { connectFrontier, type UrlUpdate } from '../src/frontier.ts';
import { createGuard } from '../src/ssrf.ts';
import { processHost, workLoop, type Deps } from '../src/worker.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const { DATABASE_URL } = process.env;

/** A fresh schema per test, so tests neither see each other nor the demo data. */
async function freshSchema(t: test.TestContext) {
  const schema = `t_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.href;
}
const cand = (url: string, depth = 1) => ({ url, origin: new URL(url).origin, depth, redirects: 0 });
const done = (over: Partial<UrlUpdate> = {}): UrlUpdate => ({ state: 'queued', status: 200, etag: null, lastModified: null, contentHash: null, duplicateOf: null, size: 1, hasBody: false, intervalS: 3600, attempts: 0, fetched: true, changed: true, reason: null, retryInS: 3600, ...over });
const host0 = { delayMs: 0, failCount: 0, requests: 1 };

test('workers starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const url = await freshSchema(t);
  const frontiers = await Promise.all(Array.from({ length: 8 }, () => connectFrontier(url, { leaseS: 10, pageBudget: 10 })));
  await Promise.all(frontiers.map((f) => f.close()));
});

async function workers(t: test.TestContext, n: number, leaseS: number) {
  const url = await freshSchema(t);
  const list = await Promise.all(Array.from({ length: n }, () => connectFrontier(url, { leaseS, pageBudget: 10 })));
  t.after(() => Promise.all(list.map((w) => w.close())));
  return list;
}

test('the host queue: 40 parallel claims over 5 due hosts give 5 leases, one per host', { skip: !DATABASE_URL }, async (t) => {
  const pool = await workers(t, 3, 30);
  await pool[0].enqueue(Array.from({ length: 5 }, (_, i) => cand(`http://host${i}.test/x`)));
  const claims = await Promise.all(Array.from({ length: 40 }, (_, i) => pool[i % 3].claim(`w${i % 3}`)));
  const got = claims.filter((c) => c !== null);
  assert.equal(got.length, 5);
  assert.equal(new Set(got.map((c) => c.host)).size, 5);
});

test('the host queue: the delay after a request, in the database clock', { skip: !DATABASE_URL }, async (t) => {
  const [a, b] = await workers(t, 2, 30);
  await a.enqueue([cand('http://one.test/x'), cand('http://one.test/y')]);
  const lease = (await a.claim('a'))!;
  assert.equal(await b.claim('b'), null, 'a held host is not handed out twice');
  await a.release(lease, { delayMs: 600, failCount: 0, requests: 1 });
  assert.equal(await b.claim('b'), null, 'the delay is not over');
  await sleep(650);
  assert.equal((await b.claim('b'))?.host, 'http://one.test');
});

test('the host queue: a lease that is never returned expires, the old owner can no longer write', { skip: !DATABASE_URL }, async (t) => {
  const [a, b] = await workers(t, 2, 0.4);
  await a.enqueue([cand('http://one.test/x'), cand('http://one.test/y')]);
  const crashed = (await a.claim('crashed'))!; // never released: the process died
  const row = (await a.nextUrl(crashed))!;
  assert.equal(await b.claim('b'), null, 'while the lease is valid nobody else gets the host');
  await sleep(500);
  const taken = (await b.claim('b'))!;
  assert.equal(taken?.host, crashed.host, 'another worker takes over after the lease expired');
  assert.equal(await a.finish(crashed, row.id, done(), host0), false, 'the stale result is dropped');
  assert.equal(await b.finish(taken, row.id, done(), { delayMs: 0, failCount: 0, requests: 1 }), true);
  assert.equal((await b.claim('b'))?.host, 'http://one.test', 'the second URL is still due');
});

test('the host queue: a host whose URLs are all in the future is not due', { skip: !DATABASE_URL }, async (t) => {
  const [a] = await workers(t, 1, 30);
  await a.enqueue([cand('http://one.test/x')]);
  const lease = (await a.claim('a'))!;
  const row = (await a.nextUrl(lease))!;
  await a.finish(lease, row.id, done({ retryInS: 3600 }), host0);
  assert.equal(await a.claim('a'), null);
  assert.equal(await a.nextUrl(lease), null);
});

test('URLs: unique, budget per host, breadth first, recrawl order, duplicates', { skip: !DATABASE_URL }, async (t) => {
  const url = await freshSchema(t);
  const f = await connectFrontier(url, { leaseS: 5, pageBudget: 5 });
  t.after(() => f.close());
  const many = Array.from({ length: 20 }, (_, i) => cand(`http://big.test/p${i}`, i < 3 ? 1 : 2));
  assert.equal(await f.enqueue([...many, ...many]), 5, 'twenty known URLs, five fit the budget; duplicates inside one call count once');
  assert.equal(await f.enqueue(many), 0, 'known URLs are not inserted again');
  assert.equal(await f.enqueue([cand('http://other.test/a'), cand('http://big.test/new')]), 1, 'the budget is per host');
  const depths = (await f.pool.query("SELECT depth FROM urls WHERE host = 'http://big.test' ORDER BY depth")).rows.map((r) => r.depth);
  assert.deepEqual(depths, [1, 1, 1, 2, 2], 'shallow URLs win when the budget is short');

  const lease = (await f.claim('w'))!;
  const first = (await f.nextUrl(lease))!;
  assert.equal(first.depth, 1);
  assert.equal(await f.findDuplicate('h1', first.id), null);
  await f.finish(lease, first.id, done({ contentHash: 'h1', hasBody: true, retryInS: 0 }), host0);
  const lease2 = (await f.claim('w'))!;
  const next = (await f.nextUrl(lease2))!;
  assert.ok(next.id !== first.id || lease2.host !== lease.host);
  assert.equal(await f.findDuplicate('h1', next.id), first.id);
  await f.pool.query('UPDATE urls SET has_body = false WHERE id = $1', [first.id]);
  assert.equal(await f.findDuplicate('h1', next.id), null, 'a noindex page was never stored, so nothing is a duplicate of it');
  const seen = await f.nextUrl(lease);
  assert.equal(seen?.fetched, false, 'URLs that were never fetched come before recrawls');
});

test('end to end against the fake web: polite, robots-aware, deduplicating, no violation', { skip: !DATABASE_URL, timeout: 60_000 }, async (t) => {
  const web = createFakeWeb({ hosts: 6, pages: 8, minDelayMs: 100, maxCrawlDelayMs: 300, domain: 'web.test' });
  web.server.listen(0, '127.0.0.1');
  await once(web.server, 'listening');
  const port = (web.server.address() as AddressInfo).port;
  web.options.portSuffix = `:${port}`;
  const dir = await mkdtemp(join(tmpdir(), 'crawl-'));
  const url = await freshSchema(t);
  const config = loadConfig({ MIN_DELAY_MS: '100', MAX_CRAWL_DELAY_S: '0.3', MAX_ATTEMPTS: '2', MAX_BACKOFF_S: '0.3', FETCH_TIMEOUT_MS: '500', LEASE_S: '5', PAGE_BUDGET: '30', MAX_DEPTH: '5', ROBOTS_RETRY_S: '1', SCOPE_SUFFIX: '.web.test' });
  const workers = await Promise.all(Array.from({ length: 3 }, () => connectFrontier(url, { leaseS: config.leaseS, pageBudget: config.pageBudget })));
  let stop = false;
  const loops: Promise<void>[] = [];
  t.after(async () => {
    stop = true;
    await Promise.all(loops);
    await Promise.all(workers.map((w) => w.close()));
    web.server.closeAllConnections();
    web.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  // Every name goes to the local fake; only 127.0.0.0/8 is opened for it.
  const deps = (i: number): Deps => ({ config, frontier: workers[i], bodies: createBodyStore(dir), fetch: fetchUrl, resolve: async () => ['127.0.0.1'], guard: createGuard(['127.0.0.0/8']), now: Date.now });
  await workers[0].enqueue(['h001', 'h003', 'h005'].map((h) => cand(`http://${h}.web.test:${port}/`, 0)));
  for (let w = 0; w < 3; w++) for (let i = 0; i < 4; i++) loops.push(workLoop(`w${w}`, deps(w), () => stop, 50));

  const queued = async () => Number((await workers[0].pool.query("SELECT count(*) FROM urls WHERE state = 'queued' AND fetched_at IS NULL")).rows[0].count);
  for (let i = 0; i < 100 && (i < 5 || (await queued()) > 0); i++) await sleep(250);
  await sleep(500);
  assert.equal(await queued(), 0, 'the crawl ran dry');

  const report = web.report();
  assert.deepEqual(report.violations, { concurrency: 0, delay: 0, retryAfter: 0, robots: 0, nofollow: 0 }, JSON.stringify(report.violationExamples));
  assert.equal(report.maxInflightOnAnyHost, 1);
  assert.ok(report.hostsSeen >= 4, `cross-host links were followed (${report.hostsSeen} hosts)`);

  const q = async (sql: string) => (await workers[0].pool.query(sql)).rows;
  const byReason = Object.fromEntries((await q("SELECT coalesce(reason, state) AS r, count(*)::int AS n FROM urls GROUP BY 1")).map((r) => [r.r, r.n]));
  assert.ok(byReason.noindex >= 1, 'noindex pages were visited but not stored');
  assert.equal((await q("SELECT count(*)::int AS n FROM urls WHERE reason = 'noindex' AND has_body")).at(0).n, 0);
  assert.ok(byReason.duplicate >= 1, 'a duplicate was recognised');
  assert.ok(byReason['robots.txt'] >= 1, 'a forbidden URL was queued and then blocked, never requested');
  assert.equal((await q("SELECT count(*)::int AS n FROM urls WHERE url LIKE '%/nofollow/%'")).at(0).n, 0, 'rel=nofollow links were not queued');
  assert.equal((await q("SELECT count(*)::int AS n FROM urls WHERE host LIKE 'http://h003%' AND state = 'failed'")).at(0).n >= 1, true, 'the 503 host gave up after its attempts');
  const stored = (await q("SELECT count(*)::int AS n FROM urls WHERE has_body")).at(0).n;
  assert.ok(stored >= 10, `${stored} bodies stored`);
  assert.deepEqual(await createBodyStore(dir).get((await q("SELECT content_hash FROM urls WHERE has_body LIMIT 1")).at(0).content_hash).then((b) => b?.toString().slice(0, 15)), '<!doctype html>');
  const stats = (await workers[0].stats()) as { pagesFetched: number; requests: number };
  assert.ok(stats.pagesFetched >= stored && stats.requests > stats.pagesFetched);
});

test('a robots.txt with NUL bytes does not stop the host: the state is saved', { skip: !DATABASE_URL }, async (t) => {
  const [f] = await workers(t, 1, 30);
  await f.enqueue([cand('http://nul.test/x')]);
  const lease = (await f.claim('w'))!;
  const config = loadConfig({});
  const deps = { config, frontier: f, bodies: createBodyStore('.'), resolve: async () => [], guard: createGuard(), now: Date.now,
    fetch: async () => ({ status: 200, headers: {}, body: Buffer.from('User-agent: *\u0000\nDisallow: /y\u0000') }) } as Deps;
  await processHost(lease, deps);
  const { rows } = await f.pool.query('SELECT robots_state, robots_body FROM hosts');
  assert.equal(rows[0].robots_state, 'ok');
  assert.ok(!rows[0].robots_body.includes('\0'));
});
