// A fake web for the demo and the tests: hundreds of host names behind one HTTP server, some of them
// slow, broken, hostile or rate limited. It also logs every request per host and judges the crawler:
// it knows how long a polite crawler has to wait and counts every time that was not done.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip, gzipSync } from 'node:zlib';

export type FakeOptions = {
  hosts: number; // h000 ... h<hosts-1>
  pages: number; // pages per host
  minDelayMs: number; // what the crawler is configured to wait at least
  maxCrawlDelayMs: number; // cap the crawler puts on Crawl-delay
  changeMs: number; // every fifth page changes this often
  domain: string; // e.g. web.test
  portSuffix: string; // ":1234" when the server does not run on port 80 (tests); set it before the first request
};
export const defaults: FakeOptions = {
  portSuffix: '', hosts: 300, pages: 30, minDelayMs: 1000, maxCrawlDelayMs: 30_000, changeMs: 20_000, domain: 'web.test' };

type Kind = 'normal' | '503' | 'hang' | 'robots500' | 'loop' | 'reset' | 'pdf' | 'badgzip' | 'denyall' | 'notfound' | 'trap' | 'limited' | 'big' | 'bomb' | 'hub';
type Profile = { index: number; kind: Kind; latencyMs: number; crawlDelayS: number | null; robots: boolean; gzip: boolean; validators: 'both' | 'etag' | 'lm' };
const BROKEN: Record<number, Kind> = { 3: '503', 13: 'hang', 23: 'robots500', 33: 'loop', 43: 'reset', 53: 'pdf', 63: 'badgzip', 73: 'denyall', 83: 'notfound' };
const SPECIAL: Record<string, Kind> = { hub: 'hub', trap: 'trap', limited: 'limited', big: 'big', bomb: 'bomb' };
const WORDS = ['index', 'crawl', 'frontier', 'queue', 'host', 'delay', 'robots', 'page', 'link', 'cache', 'merge', 'shard', 'lease', 'token'];

export function createFakeWeb(partial: Partial<FakeOptions> = {}) {
  const o = { ...defaults, ...partial }; // o is public, see the return value
  const started = Date.now();
  const suffix = `.${o.domain}`;

  function profile(host: string): Profile | null {
    if (!host.endsWith(suffix)) return null;
    const label = host.slice(0, -suffix.length);
    const m = /^h(\d{3})$/.exec(label);
    const index = m ? Number(m[1]) : 0;
    const kind = SPECIAL[label] ?? (m && index < o.hosts ? (BROKEN[index] ?? 'normal') : null);
    if (!kind) return null;
    const robots = kind === 'trap' || kind === 'denyall' || (kind !== 'hub' && kind !== 'limited' && index % 7 !== 0);
    return {
      index, kind, latencyMs: [10, 20, 40, 80, 160][index % 5],
      crawlDelayS: robots ? (index === 6 ? 120 : index % 25 === 5 ? 1 : null) : null, // no robots.txt, no Crawl-delay
      robots,
      gzip: index % 2 === 0,
      validators: (['both', 'etag', 'lm', 'both'] as const)[index % 4],
    };
  }

  // What a polite crawler must do, as seen from this side.
  type Stat = { inflight: number; maxInflight: number; lastEnd: number | null; minGap: number | null; requiredMs: number; requests: number; retryUntil: number; limitedCount: number };
  const stats = new Map<string, Stat>();
  const violations = { concurrency: 0, delay: 0, retryAfter: 0, robots: 0, nofollow: 0 };
  const examples: string[] = [];
  const perSecond = new Map<number, number>();
  const answers = new Map<number, number>(); // status code -> count (0: no answer, the connection was cut)
  let total = 0;
  let first = 0;
  let last = 0;
  const violate = (kind: keyof typeof violations, text: string) => {
    violations[kind]++;
    if (examples.length < 10) examples.push(`${kind}: ${text}`);
  };

  const filler = (p: Profile, k: number) => Array.from({ length: 120 }, (_, j) => WORDS[(p.index * 7 + k * 13 + j * 5) % WORDS.length]).join(' ');
  const link = (href: string, text: string, rel = '') => `<a href="${href}"${rel ? ` rel="${rel}"` : ''}>${text}</a>`;
  const html = (title: string, body: string, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;

  function pageFor(host: string, p: Profile, path: string, now: number): { body: string; modified: number } | null {
    const label = host.slice(0, -suffix.length);
    const { pages, hosts } = o;
    const bucket = Math.floor(now / o.changeMs);
    if (p.kind === 'hub') {
      const page = Number(new URL(path, 'http://x').searchParams.get('p') ?? 0);
      const names = Array.from({ length: 80 }, (_, j) => page * 80 + j).filter((n) => n < hosts).map((n) => `h${String(n).padStart(3, '0')}`);
      const special = page === 0 ? ['trap', 'limited', 'big', 'bomb', 'loopback', 'private', 'metadata'] : [];
      const next = (page + 1) * 80 < hosts ? link(`/?p=${page + 1}`, 'next') : '';
      return { body: html(`hub ${page}`, [...names, ...special].map((n) => link(`http://${n}${suffix}${o.portSuffix}/`, n)).join(' ') + next), modified: started };
    }
    if (p.kind === 'big') return { body: html('big', `<p>${'x'.repeat(4 * 1024 * 1024)}</p>`), modified: started };
    if (p.kind === 'trap') {
      // Endless: every path has children, one of them with a very long name.
      const base = path === '/' ? '/t' : path.replace(/\/$/, '');
      return { body: html(`trap ${base.length}`, [link(`${base}/a`, 'a'), link(`${base}/b`, 'b'), link(`${base}/${'z'.repeat(300)}`, 'long'), `<p>${base}</p>`].join(' ')), modified: started };
    }
    if (p.kind === 'notfound' && path !== '/') return null;
    if (p.kind === 'notfound') return { body: html('gone', link('/p/1', 'one') + link('/p/2', 'two')), modified: started };
    const m = /^\/(p|dup|noindex|nofollow|private)\/(\d+)$/.exec(path);
    if (path === '/') {
      const all = Array.from({ length: pages }, (_, k) => link(`/p/${k}`, `page ${k}`)).join(' ');
      return { body: html(label, all + link('/noindex/1', 'secret') + link('/dup/3', 'copy')), modified: started };
    }
    if (!m) return null;
    const [, kind, kText] = m;
    const k = Number(kText);
    if (kind === 'noindex') return { body: html('noindex', `<p>${filler(p, k)}</p>`, '<meta name="robots" content="noindex">'), modified: started };
    if (kind === 'private' || kind === 'nofollow') return { body: html(kind, `<p>${filler(p, k)}</p>`), modified: started };
    if (k >= pages) return null;
    const changing = k % 5 === 0;
    const links = [link(`/p/${(k + 1) % pages}`, 'next'), link(`/p/${(k + 7) % pages}`, 'skip'), link(`/private/${k}`, 'private'), link(`/nofollow/${k}`, 'x', 'nofollow')];
    if (k % 10 === 0) links.push(link(`http://h${String((p.index + k + 1) % hosts).padStart(3, '0')}${suffix}${o.portSuffix}/p/1`, 'elsewhere'));
    // /dup/3 serves exactly the bytes of /p/3: same content under two URLs.
    const body = html(`${label} page ${k}`, `<p>${filler(p, k)}</p>${changing ? `<p>edition ${bucket}</p>` : ''}${links.join(' ')}`);
    return { body, modified: changing ? bucket * o.changeMs : started };
  }

  function send(req: IncomingMessage, res: ServerResponse, p: Profile, body: string, modified: number) {
    const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    const lastModified = new Date(modified).toUTCString();
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
    if (p.validators !== 'lm') headers.etag = etag;
    if (p.validators !== 'etag') headers['last-modified'] = lastModified;
    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    if (inm ? inm === etag : ims ? Date.parse(ims) >= Date.parse(lastModified) : false) return res.writeHead(304, headers).end();
    if (p.gzip && String(req.headers['accept-encoding']).includes('gzip')) {
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip' }).end(gzipSync(body));
    } else {
      res.writeHead(200, headers).end(body);
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse, host: string, p: Profile, s: Stat) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const now = Date.now();
    await sleep(p.latencyMs);
    const robotsTxt = path === '/robots.txt';
    if (robotsTxt) {
      if (p.kind === 'robots500') return void res.writeHead(500).end('oops');
      if (!p.robots) return void res.writeHead(404).end('none');
      const delay = p.crawlDelayS ? `Crawl-delay: ${p.crawlDelayS}\n` : '';
      const rules = p.kind === 'denyall' ? 'Disallow: /\n' : 'Disallow: /private/\n';
      return void res.writeHead(200, { 'content-type': 'text/plain' }).end(`User-agent: otherbot\nDisallow: /\n\nUser-agent: *\n${rules}${delay}`);
    }
    // Things a correct crawler never asks for:
    if (p.robots && p.kind !== 'robots500' && (p.kind === 'denyall' || path.startsWith('/private/'))) violate('robots', `${host}${path}`);
    if (p.kind === 'robots500') violate('robots', `${host}${path} after robots.txt answered 500`);
    if (path.startsWith('/nofollow/')) violate('nofollow', `${host}${path}`);

    switch (p.kind) {
      case '503': return void res.writeHead(503).end('busy');
      case 'hang': return void setTimeout(() => res.destroy(), 120_000).unref();
      case 'reset': return void req.socket.destroy();
      case 'pdf': return void res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4 not html');
      case 'badgzip': return void res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end('this is not gzip data');
      case 'loop': {
        const n = Number(/^\/r\/(\d+)$/.exec(path)?.[1] ?? -1) + 1;
        return void res.writeHead(302, { location: `/r/${n}` }).end();
      }
      case 'bomb': {
        // 200 MiB of zeros, a few hundred KB on the wire.
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
        const gzip = createGzip();
        gzip.pipe(res);
        const zeros = Buffer.alloc(1024 * 1024);
        let sent = 0;
        const pump = () => { while (sent++ < 200 && !res.destroyed) if (!gzip.write(zeros)) return void gzip.once('drain', pump); gzip.end(); };
        res.on('close', () => gzip.destroy());
        return pump();
      }
      case 'limited': {
        // Every fifth request is answered with 429 and "wait 2 s". Coming back sooner is counted.
        if (now < s.retryUntil) violate('retryAfter', `${host} came back ${s.retryUntil - now} ms too early`);
        if (++s.limitedCount % 5 === 0) {
          s.retryUntil = Date.now() + 2000;
          return void res.writeHead(429, { 'retry-after': '2' }).end('slow down');
        }
      }
    }
    const page = pageFor(host, p, path + url.search, now);
    if (!page) return void res.writeHead(404).end('not found');
    send(req, res, p, page.body, page.modified);
  }

  const server = createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0].toLowerCase();
    const p = profile(host);
    if (!p) {
      if (req.url === '/__report') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(report()));
      return void res.writeHead(req.url === '/__health' ? 200 : 404).end();
    }
    const start = Date.now();
    const s = stats.get(host) ?? { inflight: 0, maxInflight: 0, lastEnd: null, minGap: null, requiredMs: Math.max(o.minDelayMs, Math.min((p.crawlDelayS ?? 0) * 1000, o.maxCrawlDelayMs)), requests: 0, retryUntil: 0, limitedCount: 0 };
    stats.set(host, s);
    if (s.inflight > 0) violate('concurrency', `${host}: ${s.inflight + 1} requests at once`);
    else if (s.lastEnd !== null) {
      const gap = start - s.lastEnd;
      s.minGap = s.minGap === null ? gap : Math.min(s.minGap, gap);
      if (gap < s.requiredMs) violate('delay', `${host}: ${gap} ms after the previous request, ${s.requiredMs} ms required`);
    }
    s.inflight++;
    s.maxInflight = Math.max(s.maxInflight, s.inflight);
    s.requests++;
    total++;
    first ||= start;
    last = start;
    perSecond.set(Math.floor(start / 1000), (perSecond.get(Math.floor(start / 1000)) ?? 0) + 1);
    res.on('close', () => {
      const code = res.writableFinished ? res.statusCode : 0;
      answers.set(code, (answers.get(code) ?? 0) + 1);
      s.inflight--;
      s.lastEnd = Date.now();
    });
    serve(req, res, host, p, s).catch(() => res.destroyed || res.writeHead(500).end());
  });

  function report() {
    const rows = [...stats].map(([host, s]) => ({ host, requests: s.requests, maxInflight: s.maxInflight, minGapMs: s.minGap, requiredMs: s.requiredMs }));
    const tight = rows.filter((r) => r.minGapMs !== null).sort((a, b) => a.minGapMs! - a.requiredMs - (b.minGapMs! - b.requiredMs)).slice(0, 3);
    return {
      requests: total,
      hostsSeen: stats.size,
      seconds: first ? Number(((last - first) / 1000).toFixed(1)) : 0,
      peakRequestsPerSecond: Math.max(0, ...perSecond.values()),
      maxInflightOnAnyHost: Math.max(0, ...rows.map((r) => r.maxInflight)),
      answers: Object.fromEntries(answers),
      violations,
      violationExamples: examples,
      closestToTheLimit: tight,
    };
  }
  return { server, report, options: o };
}
