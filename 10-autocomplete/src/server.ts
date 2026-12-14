import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Suggest } from './suggest.ts';
import { MAX_TERM } from './text.ts';

const MAX_BODY = 1024;

type Asset = { body: Buffer; type: string; etag: string };
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

/** The page is three small files; they are read once and served from memory. Only these paths exist. */
export function loadAssets(dir: string): Map<string, Asset> {
  return new Map(
    Object.entries(FILES).map(([path, [file, type]]) => {
      const body = readFileSync(join(dir, file));
      return [path, { body, type, etag: etagOf(body) }];
    }),
  );
}

const etagOf = (body: string | Buffer) => `"${createHash('sha1').update(body).digest('base64url').slice(0, 16)}"`;
const matches = (header: string | undefined, etag: string) => !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// JSON.stringify leaves < > & unescaped. Escaping them keeps a stored "<script>" harmless even if
// someone renders a body as HTML by mistake.
const safeJson = (value: unknown) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY, ...extra });
  res.end(safeJson(body));
}

async function readQuery(req: IncomingMessage): Promise<string | 413 | null> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return 413;
  }
  try {
    const { q } = JSON.parse(body);
    return typeof q === 'string' && q.length <= MAX_TERM ? q : null;
  } catch {
    return null;
  }
}

export type AppOptions = {
  /** Seconds a short prefix may be cached by nginx and browsers. */
  cacheSeconds: number;
  /** Prefixes up to this length are shared by many users and may be cached by nginx. */
  sharedPrefixLength: number;
};

export function createApp(service: Suggest, assets: Map<string, Asset>, { cacheSeconds, sharedPrefixLength }: AppOptions) {
  // Time the app itself spends on a suggest request (the last 4096), so that transport and proxy noise can be told apart.
  const handled = new Float64Array(4096);
  let handledCount = 0;
  const handlingMs = () => {
    const sorted = Array.from(handled.subarray(0, Math.min(handledCount, handled.length))).sort((a, b) => a - b);
    const at = (p: number) => (sorted.length ? +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(3) : null);
    return { samples: sorted.length, p50: at(0.5), p99: at(0.99), max: at(1) };
  };
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (path === '/api/suggest') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Use GET' }, { allow: 'GET' });
        const q = url.searchParams.get('q');
        if (q === null || q.length > MAX_TERM) return json(res, 400, { error: `Send q, at most ${MAX_TERM} characters` });
        const began = performance.now();
        const result = service.suggest(q);
        if (!result) return json(res, 503, { error: 'Index not built yet' }, { 'retry-after': '2' });

        const body = safeJson({ prefix: result.prefix, suggestions: result.suggestions });
        const etag = etagOf(body);
        // nginx caches a response only if it is not "private". Short prefixes are typed by many people,
        // long ones are nearly unique and would only fill the cache.
        const shared = result.prefix.length <= sharedPrefixLength;
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': shared ? `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}` : `private, max-age=${cacheSeconds}`,
          etag,
          ...SECURITY,
        };
        if (matches(req.headers['if-none-match'], etag)) {
          res.writeHead(304, headers);
          return res.end();
        }
        res.writeHead(200, headers);
        res.end(body);
        handled[handledCount++ % handled.length] = performance.now() - began;
        return;
      }

      if (path === '/api/searches') {
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST' }, { allow: 'POST' });
        const q = await readQuery(req);
        if (q === 413) return json(res, 413, { error: 'Body too large' });
        if (q === null) return json(res, 400, { error: `Send JSON {"q": "..."} with Content-Type application/json, q at most ${MAX_TERM} characters` });
        // The same answer for recorded and rejected terms: a caller cannot probe the blocklist.
        service.record(q, String(req.headers['x-real-ip'] ?? req.socket.remoteAddress));
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }

      if (path === '/healthz') return json(res, service.ready() ? 200 : 503, { ready: service.ready() });
      if (path === '/stats') return json(res, 200, { host: hostname(), ...service.stats(), suggestHandlingMs: handlingMs(), pendingTerms: service.pending(), memory: process.memoryUsage() });

      const asset = assets.get(path);
      if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
        if (matches(req.headers['if-none-match'], asset.etag)) {
          res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' });
          return res.end();
        }
        res.writeHead(200, { 'content-type': asset.type, etag: asset.etag, 'cache-control': 'no-cache', ...SECURITY });
        return res.end(req.method === 'HEAD' ? undefined : asset.body);
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
    }
  });
}

/** Stops taking connections, lets running requests finish, cuts what is left after ms. */
export function drain(server: Server, ms: number) {
  const idle = setInterval(() => server.closeIdleConnections(), 100);
  const cut = setTimeout(() => server.closeAllConnections(), ms);
  return new Promise<void>((resolve) =>
    server.close(() => {
      clearInterval(idle);
      clearTimeout(cut);
      resolve();
    }),
  );
}
