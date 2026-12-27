import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Api, Settings } from './db.ts';
import { parseClock } from './schedule.ts';

const MAX_BODY = 16 * 1024;
const ID = /^[\w.@:-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Asks the runtime instead of its list of names: the list leaves out valid ones such as Asia/Kolkata. */
function isTimeZone(name: string) {
  if (/^[+-]/.test(name)) return false; // an offset knows nothing about daylight saving time
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export interface Limits {
  urgentTtlMs: number;
  marketingTtlMs: number;
}

class Bad extends Error {}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Bad('Content-Type must be application/json');
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Bad('Body too large');
  }
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new Bad('Body must be a JSON object');
}

function text(o: Record<string, unknown>, key: string, max: number, optional = false): string {
  const v = o[key];
  if (v === undefined && optional) return '';
  if (typeof v !== 'string' || v.length === 0 || v.length > max || v.includes('\u0000')) throw new Bad(`${key}: string of 1 to ${max} characters required`);
  return v;
}

function parseSettings(o: Record<string, unknown>): Settings {
  const timeZone = o.timeZone === undefined ? 'UTC' : text(o, 'timeZone', 64);
  if (!isTimeZone(timeZone)) throw new Bad('timeZone: IANA name such as Europe/Berlin required');
  const q = o.quietHours as { start?: string; end?: string } | null | undefined;
  if (q && (typeof q.start !== 'string' || typeof q.end !== 'string' || parseClock(q.start) === null || parseClock(q.end) === null)) throw new Bad('quietHours: {"start": "22:00", "end": "07:00"} required');
  const optOut = o.optOut ?? [];
  if (!Array.isArray(optOut) || optOut.length > 50 || optOut.some((c) => typeof c !== 'string' || !ID.test(c))) throw new Bad('optOut: list of category names required');
  const cap = o.marketingCapPerDay ?? 3;
  if (!Number.isInteger(cap) || (cap as number) < 0 || (cap as number) > 1000) throw new Bad('marketingCapPerDay: integer 0 to 1000 (0 = no cap)');
  const token = o.deviceToken ?? null;
  if (token !== null && (typeof token !== 'string' || token.length === 0 || token.length > 512 || token.includes('\u0000'))) throw new Bad('deviceToken: string or null');
  return { timeZone, quietStart: q ? q.start! : null, quietEnd: q ? q.end! : null, optOut: optOut as string[], marketingCap: cap as number, deviceToken: token };
}

function parseExpiry(o: Record<string, unknown>, now: number, defaultTtlMs: number): number {
  if (o.expiresAt === undefined) return now + defaultTtlMs;
  const t = typeof o.expiresAt === 'string' ? Date.parse(o.expiresAt) : NaN;
  if (Number.isNaN(t) || t <= now) throw new Bad('expiresAt: ISO time in the future required');
  return t;
}

export function createApp(api: Api, limits: Limits, now: () => number = Date.now) {
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      const method = req.method;
      let m: RegExpMatchArray | null;

      if (path === '/health') return await api.ping(), json(res, 200, { ok: true });
      if (path === '/stats' && method === 'GET') return json(res, 200, await api.stats());

      if ((m = path.match(/^\/users\/([^/]+)$/))) {
        if (!ID.test(m[1])) throw new Bad('Invalid user id');
        if (method === 'PUT') {
          await api.upsertUser(m[1], parseSettings(await readJson(req)));
          return json(res, 200, { id: m[1] });
        }
        if (method === 'GET') {
          const user = await api.user(m[1]);
          return user ? json(res, 200, user) : json(res, 404, { error: 'Not found' });
        }
      }

      if (path === '/notifications' && method === 'POST') {
        const o = await readJson(req);
        const priority = o.priority;
        if (priority !== 'urgent' && priority !== 'marketing') throw new Bad('priority: "urgent" or "marketing" required');
        const n = {
          dedupeKey: text(o, 'dedupeKey', 200),
          userId: text(o, 'userId', 64),
          category: text(o, 'category', 64),
          priority,
          title: text(o, 'title', 200),
          body: text(o, 'body', 2000),
          expiresAt: parseExpiry(o, now(), priority === 'urgent' ? limits.urgentTtlMs : limits.marketingTtlMs),
        } as const;
        if (!ID.test(n.userId) || !ID.test(n.category)) throw new Bad('userId and category: letters, digits, . _ @ : - only');
        if (!(await api.user(n.userId))) return json(res, 404, { error: 'Unknown user' });
        const { created, row } = await api.createNotification(n, now());
        // Same key, different content: a client bug, not a retry. Answering 200 would hide it.
        if (!created && (row.userId !== n.userId || row.priority !== n.priority || row.title !== n.title || row.body !== n.body || row.category !== n.category)) {
          return json(res, 409, { error: 'dedupeKey already used for a different notification' });
        }
        return json(res, created ? 201 : 200, row);
      }
      if ((m = path.match(/^\/notifications\/([^/]+)$/)) && method === 'GET') {
        const row = UUID.test(m[1]) ? await api.notification(m[1]) : null;
        return row ? json(res, 200, row) : json(res, 404, { error: 'Not found' });
      }

      if (path === '/campaigns' && method === 'POST') {
        const o = await readJson(req);
        const c = {
          dedupeKey: text(o, 'dedupeKey', 200),
          category: text(o, 'category', 64),
          title: text(o, 'title', 200),
          body: text(o, 'body', 2000),
          expiresAt: parseExpiry(o, now(), limits.marketingTtlMs),
        };
        if (!ID.test(c.category)) throw new Bad('category: letters, digits, . _ @ : - only');
        const { created, row } = await api.createCampaign(c, now());
        if (!created && (row.category !== c.category || row.title !== c.title || row.body !== c.body)) {
          return json(res, 409, { error: 'dedupeKey already used for a different campaign' });
        }
        return json(res, created ? 202 : 200, row); // the fan-out runs in the workers
      }
      if ((m = path.match(/^\/campaigns\/([^/]+)$/)) && method === 'GET') {
        const row = UUID.test(m[1]) ? await api.campaign(m[1]) : null;
        return row ? json(res, 200, row) : json(res, 404, { error: 'Not found' });
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof Bad) return json(res, 400, { error: error.message });
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
    }
  });
}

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
