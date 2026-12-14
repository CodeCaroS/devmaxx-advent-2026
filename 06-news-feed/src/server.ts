import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Feed } from './feed.ts';

const MAX_BODY = 4096;
export const MAX_POST_LENGTH = 500;
const MAX_LIMIT = 50;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Identity is a plain header: anyone can claim any id. Fine for a demo, see README, "Grenzen".
const userOf = (req: IncomingMessage) => {
  const value = String(req.headers['x-user-id'] ?? '');
  return /^[1-9][0-9]{0,11}$/.test(value) ? Number(value) : null;
};
const idOf = (value: string | null | undefined) => (value && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : null);

async function readText(req: IncomingMessage): Promise<string | null> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  req.setEncoding('utf8');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return null;
  }
  try {
    const { body } = JSON.parse(raw);
    const text = typeof body === 'string' ? body.trim() : '';
    if (text.includes('\u0000')) return null; // Postgres text cannot hold NUL
    return text.length > 0 && text.length <= MAX_POST_LENGTH ? text : null;
  } catch {
    return null;
  }
}

type Extra = { backlog(): Promise<number>; wake(): void };

export function createApp(feed: Feed, extra: Extra) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname;
      const method = req.method;

      if (path === '/stats' && method === 'GET') {
        return json(res, 200, { ...feed.stats, backlog: await extra.backlog() });
      }

      const user = userOf(req);
      if (user === null) return json(res, 400, { error: 'Send X-User-Id: <positive integer>' });

      if (path === '/posts' && method === 'POST') {
        const body = await readText(req);
        if (body === null) return json(res, 400, { error: `Send JSON {"body": "..."} with 1 to ${MAX_POST_LENGTH} characters` });
        const post = await feed.post(user, body);
        extra.wake();
        return json(res, 201, post);
      }

      const post = path.match(/^\/posts\/([0-9]+)$/);
      if (post && method === 'DELETE') {
        const id = idOf(post[1]);
        if (id === null) return json(res, 404, { error: 'Not found' });
        const result = await feed.remove(user, id);
        if (result === 'deleted') return res.writeHead(204).end();
        return json(res, result === 'forbidden' ? 403 : 404, { error: result === 'forbidden' ? 'Not your post' : 'Not found' });
      }

      if (path === '/feed' && method === 'GET') {
        const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20;
        const cursor = url.searchParams.get('cursor');
        const source = url.searchParams.get('source');
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT || (cursor !== null && idOf(cursor) === null) || (source !== null && source !== 'db')) {
          return json(res, 400, { error: `limit 1 to ${MAX_LIMIT}, cursor from a previous nextCursor, source=db optional` });
        }
        return json(res, 200, await feed.read(user, idOf(cursor), limit, source === 'db' ? 'db' : 'cache'));
      }

      const follow = path.match(/^\/follow\/([0-9]+)$/);
      if (follow && (method === 'POST' || method === 'DELETE')) {
        const target = idOf(follow[1]);
        if (target === null || target === user) return json(res, 400, { error: 'Pick another positive user id' });
        const changed = method === 'POST' ? await feed.follow(user, target) : await feed.unfollow(user, target);
        return json(res, changed ? 204 : 409, changed ? undefined : { error: method === 'POST' ? 'Already following' : 'Not following' });
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
    }
  });
}

/** Stops taking connections and lets running requests finish; after `ms` the rest is cut. */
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
