import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BodyStore } from './bodies.ts';
import type { Config } from './config.ts';
import type { FetchOptions, FetchResult } from './fetch.ts';
import type { Candidate, Frontier, HostLease, HostUpdate, UrlUpdate } from './frontier.ts';
import { extract, robotsDirectives } from './html.ts';
import { normalizeUrl, originOf, pathOf } from './normalize.ts';
import { ALLOW_ALL, isAllowed, MAX_ROBOTS_BYTES, parseRobots } from './robots.ts';
import { backoffMs, nextInterval, parseRetryAfter } from './schedule.ts';
import { BlockedAddressError, type Guard, type Resolver } from './ssrf.ts';

export type Deps = {
  config: Config;
  frontier: Frontier;
  bodies: BodyStore;
  fetch: (url: string, options: FetchOptions) => Promise<FetchResult>;
  resolve: Resolver;
  guard: Guard;
  now: () => number;
};

export function inScope(url: string, c: Pick<Config, 'scopeSuffix'>): boolean {
  return !c.scopeSuffix || new URL(url).hostname.endsWith(c.scopeSuffix);
}

/**
 * Does exactly one thing for a host that this worker holds the lease for: either refresh robots.txt
 * or fetch one URL. Then the lease is returned together with the time before the host may be asked
 * again. At most one request per claim keeps the delay rule simple and survives a crash: the
 * delay is only ever set on return, and a lease that is never returned expires.
 */
export async function processHost(lease: HostLease, d: Deps): Promise<void> {
  const c = d.config;
  const opts = (extra: Partial<FetchOptions> = {}): FetchOptions => ({
    userAgent: c.userAgent, timeoutMs: c.fetchTimeoutMs, maxBytes: c.maxBodyBytes, resolve: d.resolve, guard: d.guard, htmlOnly: true, ...extra,
  });
  const keep = (delayMs: number, requests = 0): HostUpdate => ({ delayMs, failCount: lease.failCount, requests });

  const ttl = lease.robotsState === 'unavailable' ? c.robotsRetryMs : c.robotsTtlMs;
  if (lease.robotsState === null || lease.robotsAgeMs === null || lease.robotsAgeMs > ttl) {
    await refreshRobots(lease, d, opts);
    return;
  }
  if (lease.robotsState === 'unavailable') {
    await d.frontier.release(lease, keep(ttl - lease.robotsAgeMs)); // not reachable through claim(), but cheap to be safe
    return;
  }
  const robots = lease.robotsState === 'ok' ? parseRobots(lease.robotsBody ?? '', c.robotsToken) : ALLOW_ALL;
  const row = await d.frontier.nextUrl(lease);
  if (!row) {
    await d.frontier.release(lease, keep(0));
    return;
  }
  // Crawl-delay is not part of RFC 9309. It is honoured as an extension, but capped, so one host cannot park a worker slot for days.
  const delayMs = Math.max(c.minDelayMs, Math.min((robots.crawlDelayS ?? 0) * 1000, c.maxCrawlDelayMs));
  const update = (u: Partial<UrlUpdate>): UrlUpdate => ({
    state: 'queued', status: null, etag: row.etag, lastModified: row.lastModified, contentHash: row.contentHash, duplicateOf: row.duplicateOf,
    size: row.size, hasBody: row.hasBody, intervalS: row.intervalS, attempts: row.attempts, fetched: false, changed: false, reason: row.reason, retryInS: 0, ...u,
  });

  if (!isAllowed(robots, pathOf(row.url))) {
    await d.frontier.finish(lease, row.id, update({ state: 'blocked', reason: 'robots.txt' }), keep(0));
    return;
  }

  // A failure: the URL gets another try (limited), and the whole host waits longer each time.
  const retry = async (reason: string, status: number | null, retryAfterMs: number | null) => {
    const failures = lease.failCount + 1;
    const wait = Math.min(c.maxBackoffMs, Math.max(delayMs, retryAfterMs ?? 0, backoffMs(failures, delayMs, c.maxBackoffMs)));
    const attempts = row.attempts + 1;
    await d.frontier.finish(lease, row.id, update({ state: attempts >= c.maxAttempts ? 'failed' : 'queued', status, attempts, reason }), { delayMs: wait, failCount: failures, requests: 1 });
  };

  let res: FetchResult;
  try {
    res = await d.fetch(row.url, opts({ etag: row.etag, lastModified: row.lastModified }));
  } catch (error) {
    if (error instanceof BlockedAddressError) {
      await d.frontier.finish(lease, row.id, update({ state: 'failed', reason: 'blocked address' }), keep(0)); // no request was made
    } else {
      await retry(error instanceof Error ? error.message : 'error', null, null);
    }
    return;
  }

  const ok: HostUpdate = { delayMs, failCount: 0, requests: 1 };
  const { status } = res;
  if (status === 429 || status >= 500) return retry(`http ${status}`, status, parseRetryAfter(res.headers['retry-after'] as string | undefined, d.now()));
  if (status >= 300 && status < 400 && status !== 304) {
    const target = res.headers.location ? normalizeUrl(res.headers.location, row.url, c.maxUrlLength) : null;
    let reason = 'redirected';
    let state: UrlUpdate['state'] = 'redirected';
    if (!target || !inScope(target, c)) [state, reason] = ['failed', 'bad redirect target'];
    else if (row.redirects + 1 > c.maxRedirects) [state, reason] = ['failed', 'too many redirects'];
    else await d.frontier.enqueue([{ url: target, origin: originOf(target), depth: row.depth, redirects: row.redirects + 1 }]);
    await d.frontier.finish(lease, row.id, update({ state, status, reason }), ok);
    return;
  }
  const interval = (changed: boolean) => nextInterval(row.fetched ? row.intervalS : null, changed, { initialS: c.recrawlInitialS, minS: c.recrawlMinS, maxS: c.recrawlMaxS });
  if (status === 304) {
    const intervalS = interval(false);
    await d.frontier.finish(lease, row.id, update({ status, intervalS, retryInS: intervalS, fetched: true, attempts: 0 }), ok);
    return;
  }
  if (status < 200 || status >= 300 || res.skipped || !res.body) {
    const reason = res.skipped ?? `http ${status}`;
    await d.frontier.finish(lease, row.id, update({ state: res.skipped ? 'skipped' : 'failed', status, reason }), ok);
    return;
  }

  const hash = createHash('sha256').update(res.body).digest('hex');
  const page = extract(new TextDecoder().decode(res.body), row.url, c.robotsToken, c.maxUrlLength);
  const header = robotsDirectives(String(res.headers['x-robots-tag'] ?? ''));
  const noindex = page.noindex || header.noindex;
  const nofollow = page.nofollow || header.nofollow;
  const changed = hash !== row.contentHash;
  const duplicateOf = await d.frontier.findDuplicate(hash, row.id);
  // noindex: the page is visited but its body is not kept. A duplicate's body is already stored under the same hash.
  const store = !noindex && !duplicateOf;
  if (store && (changed || !row.hasBody)) await d.bodies.put(hash, res.body);
  if (!duplicateOf && !nofollow && row.depth < c.maxDepth) {
    const links: Candidate[] = page.links
      .filter((url) => inScope(url, c))
      .slice(0, c.maxLinksPerPage)
      .map((url) => ({ url, origin: originOf(url), depth: row.depth + 1, redirects: 0 }));
    await d.frontier.enqueue(links);
  }
  const intervalS = interval(changed && row.fetched);
  await d.frontier.finish(lease, row.id, update({
    status, etag: String(res.headers.etag ?? '') || null, lastModified: String(res.headers['last-modified'] ?? '') || null,
    contentHash: hash, duplicateOf, size: res.body.length, hasBody: store, intervalS, retryInS: intervalS, fetched: true, changed, attempts: 0,
    reason: noindex ? 'noindex' : duplicateOf ? 'duplicate' : null,
  }), ok);
}

/** RFC 9309: 2xx is parsed, 4xx means "no rules" (allowed), everything else (5xx, redirects, errors) means "disallow all for now". */
async function refreshRobots(lease: HostLease, d: Deps, opts: (extra?: Partial<FetchOptions>) => FetchOptions): Promise<void> {
  const c = d.config;
  let state: 'ok' | 'allow_all' | 'unavailable' = 'unavailable';
  let body: string | null = null;
  let delayMs = c.robotsRetryMs;
  let failCount = lease.failCount + 1;
  let requests = 1;
  try {
    const res = await d.fetch(`${lease.host}/robots.txt`, opts({ htmlOnly: false, maxBytes: MAX_ROBOTS_BYTES }));
    if (res.status >= 200 && res.status < 300 && res.body) {
      state = 'ok';
      body = res.body.toString('utf8').replaceAll('\0', ''); // Postgres text cannot hold NUL; one hostile file must not fail the write forever
    } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      state = 'allow_all';
    } else {
      delayMs = Math.min(c.maxBackoffMs, Math.max(delayMs, parseRetryAfter(res.headers['retry-after'] as string | undefined, d.now()) ?? 0));
    }
  } catch (error) {
    if (error instanceof BlockedAddressError) [delayMs, requests] = [c.robotsTtlMs, 0]; // no request was made; look again tomorrow
  }
  if (state !== 'unavailable') {
    failCount = 0;
    const crawlDelayS = state === 'ok' ? parseRobots(body!, c.robotsToken).crawlDelayS : null;
    delayMs = Math.max(c.minDelayMs, Math.min((crawlDelayS ?? 0) * 1000, c.maxCrawlDelayMs));
  }
  await d.frontier.saveRobots(lease, { state, body }, { delayMs, failCount, requests });
}

let lastClaimError = 0;

/** One of the parallel loops of a worker process: claim a host, do one request, repeat. */
export async function workLoop(processId: string, d: Deps, stopping: () => boolean, idleMs = 250): Promise<void> {
  // Own owner per loop: the lease check compares owners, so loops sharing one name could finish each other's expired lease.
  const owner = `${processId}/${randomUUID().slice(0, 6)}`;
  while (!stopping()) {
    let lease: HostLease | null;
    try {
      lease = await d.frontier.claim(owner);
    } catch (error) {
      // 32 loops share one outage: say it once every 5 s, not 32 times a second.
      if (Date.now() - lastClaimError > 5000) console.error('claim failed, retrying every second:', (error as Error).message);
      lastClaimError = Date.now();
      await sleep(1000);
      continue;
    }
    if (!lease) {
      await sleep(idleMs + Math.random() * idleMs); // nothing is due; do not hammer the database
      continue;
    }
    try {
      await processHost(lease, d);
    } catch (error) {
      console.error(`${lease.host}:`, (error as Error).message);
      // Give the host back with a pause; if even that fails, the lease expires on its own.
      await d.frontier.release(lease, { delayMs: 5000, failCount: lease.failCount + 1, requests: 0 }).catch(() => {});
    }
  }
}
