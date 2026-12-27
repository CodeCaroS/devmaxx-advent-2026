import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isCode, type Links } from './links.ts';

const MAX_BODY = 4096;
const MAX_URL = 2048;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// "sho.rt." is the same address as "sho.rt".
const withoutDot = (host: string) => host.replace(/\.(?=:|$)/, '');

async function readUrl(req: IncomingMessage, ownHosts: ReadonlySet<string>): Promise<string | null> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  req.setEncoding('utf8'); // a character split across two chunks stays whole
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return null;
  }
  try {
    const { url } = JSON.parse(body);
    if (typeof url !== 'string' || !URL.canParse(url)) return null;
    const { protocol, href, username, password, host } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    // "https://bank.example@evil.example" looks like the bank but goes to evil.example.
    if (username || password) return null;
    // A short link to a short link hides the real target and can loop.
    if (ownHosts.has(withoutDot(host))) return null;
    return href.length <= MAX_URL ? href : null;
  } catch {
    return null;
  }
}

/** `otherHosts`: further addresses this service answers on, like "www.sho.rt" or "127.0.0.1:8080". */
export function createApp(links: Links, baseUrl: string, otherHosts: string[] = []) {
  const ownHosts = new Set([new URL(baseUrl).host, ...otherHosts.map((host) => host.toLowerCase())].map(withoutDot));
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/api/links' && req.method === 'POST') {
        const url = await readUrl(req, ownHosts);
        if (!url) return json(res, 400, { error: 'Send JSON {"url": "http(s)://..."} with Content-Type application/json' });
        const code = await links.create(url);
        return json(res, 201, { code, shortUrl: `${baseUrl}/${code}` });
      }
      if (path === '/stats' && req.method === 'GET') return json(res, 200, { ...links.stats, pendingClicks: links.pendingClicks() });

      const stats = path.match(/^\/api\/links\/([0-9A-Za-z]{7})$/);
      if (stats && req.method === 'GET') {
        const clicks = await links.clicks(stats[1]);
        return clicks === null ? json(res, 404, { error: 'Not found' }) : json(res, 200, { code: stats[1], clicks });
      }

      const code = path.slice(1);
      if (req.method === 'GET' && isCode(code)) {
        const url = await links.visit(code);
        if (url) {
          // 302 and no-store: every click comes back here and is counted.
          res.writeHead(302, { location: url, 'cache-control': 'no-store' });
          return res.end();
        }
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
    }
  });
}

/**
 * Stops taking connections and lets running requests finish, so their clicks are counted.
 * Keep-alive connections (nginx holds many) are closed as soon as they are idle; after ms the rest is cut.
 */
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
