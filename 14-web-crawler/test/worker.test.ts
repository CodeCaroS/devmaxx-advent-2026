import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BodyStore } from '../src/bodies.ts';
import { loadConfig } from '../src/config.ts';
import { FetchError, type FetchResult } from '../src/fetch.ts';
import type { Candidate, Frontier, HostLease, HostUpdate, UrlRow, UrlUpdate } from '../src/frontier.ts';
import { BlockedAddressError, createGuard } from '../src/ssrf.ts';
import { processHost, workLoop, type Deps } from '../src/worker.ts';

const HOST = 'http://site.test';
const lease = (over: Partial<HostLease> = {}): HostLease => ({ host: HOST, owner: 'w1', robotsState: 'allow_all', robotsBody: null, robotsAgeMs: 1000, failCount: 0, ...over });
const row = (over: Partial<UrlRow> = {}): UrlRow => ({ id: 1, url: `${HOST}/a`, depth: 0, redirects: 0, attempts: 0, etag: null, lastModified: null, contentHash: null, hasBody: false, duplicateOf: null, reason: null, size: null, intervalS: null, fetched: false, ...over });
const page = (body: string, headers: Record<string, string> = {}): FetchResult => ({ status: 200, headers: { 'content-type': 'text/html', ...headers }, body: Buffer.from(body) });
const status = (code: number, headers: Record<string, string> = {}): FetchResult => ({ status: code, headers, body: null });

// A frontier that only records what the worker decided; the SQL is tested against Postgres in integration.test.ts.
function harness(opts: { row?: UrlRow | null; fetch?: (url: string) => FetchResult | Error; env?: Record<string, string>; duplicate?: number | null } = {}) {
  const log = { finish: [] as { update: UrlUpdate; host: HostUpdate }[], enqueued: [] as Candidate[], robots: [] as { state: string; body: string | null; host: HostUpdate }[], released: [] as HostUpdate[], fetched: [] as string[], stored: [] as string[] };
  const frontier: Frontier = {
    claim: async () => null,
    nextUrl: async () => (opts.row === undefined ? row() : opts.row),
    findDuplicate: async () => opts.duplicate ?? null,
    enqueue: async (c) => (log.enqueued.push(...c), c.length),
    saveRobots: async (_l, r, host) => (log.robots.push({ ...r, host }), true),
    finish: async (_l, _id, update, host) => (log.finish.push({ update, host }), true),
    release: async (_l, host) => (log.released.push(host), true),
  };
  const bodies: BodyStore = { put: async (hash) => void log.stored.push(hash), get: async () => null };
  const config = loadConfig({ MIN_DELAY_MS: '1000', MAX_CRAWL_DELAY_S: '10', MAX_BACKOFF_S: '600', RECRAWL_INITIAL_S: '86400', RECRAWL_MIN_S: '3600', RECRAWL_MAX_S: '2592000', ...opts.env });
  const deps: Deps = {
    config, frontier, bodies, guard: createGuard(), resolve: async () => [], now: () => 0,
    fetch: async (url) => {
      log.fetched.push(url);
      const result = (opts.fetch ?? (() => page('<p>x</p>')))(url);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { deps, log };
}
const last = (h: ReturnType<typeof harness>) => h.log.finish.at(-1)!;

test('robots.txt is fetched first; 2xx stores the rules, with the host delay from Crawl-delay', async () => {
  const h = harness({ fetch: () => page('User-agent: *\nCrawl-delay: 3\nDisallow: /x', { 'content-type': 'text/plain' }) });
  await processHost(lease({ robotsState: null, robotsAgeMs: null }), h.deps);
  assert.deepEqual(h.log.fetched, [`${HOST}/robots.txt`]);
  assert.equal(h.log.robots[0].state, 'ok');
  assert.equal(h.log.robots[0].host.delayMs, 3000);
  assert.equal(h.log.finish.length, 0, 'one request per claim: the page waits for the next turn');
});

test('robots.txt: 4xx allows everything, 5xx / 429 / redirect / error disallow everything for now', async () => {
  const cases: [FetchResult | Error, string][] = [
    [status(404), 'allow_all'], [status(403), 'allow_all'], [status(500), 'unavailable'], [status(503, { 'retry-after': '120' }), 'unavailable'],
    [status(429), 'unavailable'], [status(301, { location: '/other' }), 'unavailable'], [new FetchError('timeout', 'x'), 'unavailable'],
  ];
  for (const [result, state] of cases) {
    const h = harness({ fetch: () => result });
    await processHost(lease({ robotsState: null, robotsAgeMs: null }), h.deps);
    assert.equal(h.log.robots[0].state, state, JSON.stringify(result));
    if (state === 'unavailable') assert.ok(h.log.robots[0].host.delayMs >= 600_000, 'retried in minutes, not seconds');
  }
  const retryAfter = harness({ fetch: () => status(503, { 'retry-after': '3000' }) });
  await processHost(lease({ robotsState: null, robotsAgeMs: null }), retryAfter.deps);
  assert.equal(retryAfter.log.robots[0].host.delayMs, 600_000, 'Retry-After is capped by MAX_BACKOFF_S');
});

test('robots.txt is cached for 24 h, an unavailable one is retried after ROBOTS_RETRY_S', async () => {
  const day = 24 * 3600 * 1000;
  const fresh = harness();
  await processHost(lease({ robotsState: 'ok', robotsBody: 'User-agent: *\nDisallow:', robotsAgeMs: day - 1000 }), fresh.deps);
  assert.deepEqual(fresh.log.fetched, [`${HOST}/a`]);
  const stale = harness();
  await processHost(lease({ robotsState: 'ok', robotsBody: '', robotsAgeMs: day + 1 }), stale.deps);
  assert.deepEqual(stale.log.fetched, [`${HOST}/robots.txt`]);
  const retry = harness();
  await processHost(lease({ robotsState: 'unavailable', robotsAgeMs: 601_000 }), retry.deps);
  assert.deepEqual(retry.log.fetched, [`${HOST}/robots.txt`]);
  const early = harness();
  await processHost(lease({ robotsState: 'unavailable', robotsAgeMs: 1000 }), early.deps);
  assert.equal(early.log.fetched.length, 0, 'while robots.txt is unavailable, no page is fetched');
});

test('a URL that robots.txt forbids is marked blocked and not fetched', async () => {
  const h = harness({ row: row({ url: `${HOST}/private/x` }) });
  await processHost(lease({ robotsState: 'ok', robotsBody: 'User-agent: *\nDisallow: /private/' }), h.deps);
  assert.equal(h.log.fetched.length, 0);
  assert.equal(last(h).update.state, 'blocked');
  assert.equal(last(h).host.requests, 0);
});

test('Crawl-delay is honoured but capped; the configured minimum always applies', async () => {
  const delay = async (body: string) => {
    const h = harness();
    await processHost(lease({ robotsState: 'ok', robotsBody: body }), h.deps);
    return last(h).host.delayMs;
  };
  assert.equal(await delay('User-agent: *\nCrawl-delay: 5'), 5000);
  assert.equal(await delay('User-agent: *\nCrawl-delay: 9999'), 10_000);
  assert.equal(await delay('User-agent: *\nCrawl-delay: 0.1'), 1000);
  assert.equal(await delay(''), 1000);
});

test('a page is stored, its links queued one level deeper, the next visit scheduled', async () => {
  const h = harness({ fetch: () => page('<a href="/b">b</a><a href="http://other.test/c">c</a>', { etag: '"v1"' }), row: row({ depth: 2 }) });
  await processHost(lease(), h.deps);
  assert.deepEqual(h.log.enqueued.map((c) => [c.url, c.depth]), [[`${HOST}/b`, 3], ['http://other.test/c', 3]]);
  assert.equal(h.log.stored.length, 1);
  const { update, host } = last(h);
  assert.deepEqual([update.state, update.status, update.etag, update.hasBody, update.intervalS, update.retryInS], ['queued', 200, '"v1"', true, 86_400, 86_400]);
  assert.deepEqual(host, { delayMs: 1000, failCount: 0, requests: 1 });
});

test('trap protection: depth limit, link cap per page, scope', async () => {
  const links = Array.from({ length: 500 }, (_, i) => `<a href="/l${i}">x</a>`).join('') + '<a href="http://outside.example/">o</a>';
  const capped = harness({ fetch: () => page(links), env: { MAX_LINKS_PER_PAGE: '50', SCOPE_SUFFIX: '.test' } });
  await processHost(lease(), capped.deps);
  assert.equal(capped.log.enqueued.length, 50);
  assert.ok(capped.log.enqueued.every((c) => c.url.endsWith('.test') || c.url.startsWith(HOST)));
  const deep = harness({ fetch: () => page(links), row: row({ depth: 3 }), env: { MAX_DEPTH: '3' } });
  await processHost(lease(), deep.deps);
  assert.equal(deep.log.enqueued.length, 0, 'at the maximum depth the page is kept but its links are not followed');
  assert.equal(last(deep).update.hasBody, true);
  const scoped = harness({ fetch: () => page('<a href="http://outside.example/">o</a><a href="http://in.test/">i</a>'), env: { SCOPE_SUFFIX: '.test' } });
  await processHost(lease(), scoped.deps);
  assert.deepEqual(scoped.log.enqueued.map((c) => c.url), ['http://in.test/']);
});

test('noindex keeps the body out, nofollow keeps the links out (meta and header)', async () => {
  const noindex = harness({ fetch: () => page('<meta name="robots" content="noindex"><a href="/b">b</a>') });
  await processHost(lease(), noindex.deps);
  assert.equal(noindex.log.stored.length, 0);
  assert.equal(last(noindex).update.hasBody, false);
  assert.equal(last(noindex).update.reason, 'noindex');
  assert.equal(noindex.log.enqueued.length, 1, 'noindex alone still follows links');
  const header = harness({ fetch: () => page('<a href="/b">b</a>', { 'x-robots-tag': 'noindex, nofollow' }) });
  await processHost(lease(), header.deps);
  assert.equal(header.log.stored.length + header.log.enqueued.length, 0);
});

test('a page with the content of another one is marked as duplicate: no body, no links', async () => {
  const h = harness({ duplicate: 7, fetch: () => page('<a href="/b">b</a>') });
  await processHost(lease(), h.deps);
  assert.equal(last(h).update.duplicateOf, 7);
  assert.equal(h.log.stored.length + h.log.enqueued.length, 0);
});

test('429 and 503 with Retry-After: the whole host waits, the URL gets a limited number of tries', async () => {
  const h = harness({ fetch: () => status(429, { 'retry-after': '90' }) });
  await processHost(lease({ failCount: 1 }), h.deps);
  assert.deepEqual([last(h).host.delayMs, last(h).host.failCount, last(h).update.attempts, last(h).update.state], [90_000, 2, 1, 'queued']);
  const noHeader = harness({ fetch: () => status(503) });
  await processHost(lease({ failCount: 3 }), noHeader.deps);
  assert.equal(last(noHeader).host.delayMs, 8000, 'exponential: the 4th failure in a row waits 1 s * 2^3');
  const last3 = harness({ row: row({ attempts: 3 }), fetch: () => status(503) });
  await processHost(lease(), last3.deps);
  assert.equal(last(last3).update.state, 'failed');
  const timeout = harness({ fetch: () => new FetchError('timeout', 'slow') });
  await processHost(lease(), timeout.deps);
  assert.equal(last(timeout).update.attempts, 1);
  assert.equal(last(timeout).host.failCount, 1);
});

test('a success resets the failure count of the host', async () => {
  const h = harness();
  await processHost(lease({ failCount: 5 }), h.deps);
  assert.equal(last(h).host.failCount, 0);
});

test('redirects are queued, not followed: limit, bad target, scope', async () => {
  const h = harness({ fetch: () => status(301, { location: '../b#x' }), row: row({ url: `${HOST}/d/a`, redirects: 2, depth: 1 }) });
  await processHost(lease(), h.deps);
  assert.deepEqual(h.log.enqueued, [{ url: `${HOST}/b`, origin: HOST, depth: 1, redirects: 3 }]);
  assert.equal(last(h).update.state, 'redirected');
  assert.equal(h.log.fetched.length, 1, 'the target is fetched later, through the host queue');
  const tooMany = harness({ fetch: () => status(302, { location: '/n' }), row: row({ redirects: 5 }) });
  await processHost(lease(), tooMany.deps);
  assert.equal(last(tooMany).update.reason, 'too many redirects');
  assert.equal(tooMany.log.enqueued.length, 0);
  const nowhere = harness({ fetch: () => status(302) });
  await processHost(lease(), nowhere.deps);
  assert.equal(last(nowhere).update.state, 'failed');
  const other = harness({ fetch: () => status(302, { location: 'file:///etc/passwd' }) });
  await processHost(lease(), other.deps);
  assert.equal(other.log.enqueued.length, 0);
});

test('recrawl: 304 doubles the interval, a changed page halves it, never above one month', async () => {
  const known = row({ fetched: true, contentHash: 'old', intervalS: 86_400, etag: '"v1"', hasBody: true });
  const same = harness({ row: known, fetch: () => status(304) });
  await processHost(lease(), same.deps);
  assert.deepEqual([last(same).update.intervalS, last(same).update.retryInS, last(same).update.fetched, last(same).update.changed], [172_800, 172_800, true, false]);
  assert.equal(last(same).update.etag, '"v1"', 'the validators stay');
  const changed = harness({ row: known, fetch: () => page('<p>new</p>') });
  await processHost(lease(), changed.deps);
  assert.deepEqual([last(changed).update.intervalS, last(changed).update.changed], [43_200, true]);
  const old = harness({ row: { ...known, intervalS: 2_000_000 }, fetch: () => status(304) });
  await processHost(lease(), old.deps);
  assert.equal(last(old).update.intervalS, 2_592_000);
});

test('an unchanged page (same hash) is not stored again and counts as unchanged', async () => {
  const first = harness();
  await processHost(lease(), first.deps);
  const hash = last(first).update.contentHash;
  const again = harness({ row: row({ fetched: true, contentHash: hash, hasBody: true, intervalS: 3600 }) });
  await processHost(lease(), again.deps);
  assert.equal(last(again).update.changed, false);
  assert.equal(last(again).update.intervalS, 7200);
  assert.equal(again.log.stored.length, 0);
});

test('a 304 keeps what the page was before: duplicate marker, noindex reason, validators', async () => {
  const h = harness({ row: row({ fetched: true, duplicateOf: 7, reason: 'duplicate', etag: '"v"', intervalS: 3600 }), fetch: () => status(304) });
  await processHost(lease(), h.deps);
  assert.deepEqual([last(h).update.duplicateOf, last(h).update.reason, last(h).update.etag], [7, 'duplicate', '"v"']);
});

test('permanent answers: 404 fails the URL, non-HTML is skipped, a blocked address makes no request', async () => {
  const gone = harness({ fetch: () => status(404) });
  await processHost(lease(), gone.deps);
  assert.deepEqual([last(gone).update.state, last(gone).update.reason, last(gone).host.failCount], ['failed', 'http 404', 0]);
  const pdf = harness({ fetch: () => ({ status: 200, headers: {}, body: null, skipped: 'not-html' }) });
  await processHost(lease(), pdf.deps);
  assert.equal(last(pdf).update.state, 'skipped');
  const ssrf = harness({ fetch: () => new BlockedAddressError('10.0.0.1') });
  await processHost(lease(), ssrf.deps);
  assert.deepEqual([last(ssrf).update.state, last(ssrf).host.requests], ['failed', 0]);
});

test('robots.txt with NUL bytes is stored without them (Postgres text rejects NUL, the write would fail on every retry)', async () => {
  const h = harness({ fetch: () => page('User-agent: *\u0000\nDisallow: /x\u0000', { 'content-type': 'text/plain' }) });
  await processHost(lease({ robotsState: null, robotsAgeMs: null }), h.deps);
  assert.equal(h.log.robots[0].state, 'ok');
  assert.ok(!h.log.robots[0].body!.includes('\0'));
});

test('parallel loops of one process claim under different owners, so a stale loop cannot finish another loop\'s lease', async () => {
  const h = harness();
  const owners: string[] = [];
  let stop = false;
  h.deps.frontier.claim = async (owner) => (owners.push(owner), (stop = owners.length >= 2), null);
  await Promise.all([workLoop('w', h.deps, () => stop, 1), workLoop('w', h.deps, () => stop, 1)]);
  assert.equal(new Set(owners).size, 2);
  assert.ok(owners.every((o) => o.startsWith('w/')));
});
