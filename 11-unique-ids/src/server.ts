import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isName, type createMessages } from './messages.ts';
import { decode, IdError, parseId } from './snowflake.ts';

const MAX_BODY = 4096;
const MAX_TEXT = 2000;
const MAX_LIMIT = 100;
const MAX_BATCH = 1000;

type Ids = { next(): bigint; ready: boolean; worker: number | null; remainingMs(): number };

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

class BadRequest extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new BadRequest('Content-Type must be application/json');
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new BadRequest('Body too large', 413);
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new BadRequest('Body must be a JSON object');
}

export function createApp({ messages, ids }: { messages: ReturnType<typeof createMessages>; ids: Ids }) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      if (path === '/healthz' && req.method === 'GET') {
        return json(res, ids.ready ? 200 : 503, { worker: ids.worker, leaseMsLeft: ids.remainingMs() });
      }

      if (path === '/messages' && req.method === 'POST') {
        const { channel, author, body } = await readJson(req);
        if (!isName(channel) || !isName(author)) throw new BadRequest('channel and author: 1 to 64 characters of a-z 0-9 _ -');
        if (typeof body !== 'string' || body.length < 1 || body.length > MAX_TEXT) throw new BadRequest(`body: 1 to ${MAX_TEXT} characters`);
        if (body.includes('\0')) throw new BadRequest('body: NUL characters cannot be stored'); // Postgres text rejects them
        return json(res, 201, await messages.post(channel, author, body));
      }

      const page = path.match(/^\/channels\/([^/]+)\/messages$/);
      if (page && req.method === 'GET') {
        if (!isName(page[1])) throw new BadRequest('Unknown channel name format');
        const limit = Number(url.searchParams.get('limit') ?? 20);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new BadRequest(`limit: 1 to ${MAX_LIMIT}`);
        const cursor = url.searchParams.get('before');
        const before = cursor === null ? null : parseId(cursor);
        if (cursor !== null && before === null) throw new BadRequest('before must be an ID');
        return json(res, 200, await messages.page(page[1], limit, before));
      }

      const decodeId = path.match(/^\/ids\/([^/]+)$/);
      if (decodeId && req.method === 'GET') {
        const id = parseId(decodeId[1]);
        if (id === null) throw new BadRequest('Not a 63-bit decimal ID');
        return json(res, 200, { id: decodeId[1], ...decode(id) });
      }

      // Only to show many IDs fast; every one of them is made in this process.
      if (path === '/ids' && req.method === 'POST') {
        const count = Number(url.searchParams.get('count') ?? 1);
        if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH) throw new BadRequest(`count: 1 to ${MAX_BATCH}`);
        return json(res, 200, { worker: ids.worker, ids: Array.from({ length: count }, () => ids.next().toString()) });
      }

      json(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof BadRequest) return json(res, error.status, { error: error.message });
      if (error instanceof IdError) {
        // A refusal on purpose: the clock or the lease is not safe right now. Retrying later is right.
        return json(res, 503, { error: error.message, code: error.code }, { 'retry-after': '1' });
      }
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' }, { 'retry-after': '1' });
    }
  });
}

/** Stops taking connections and lets running requests finish; after ms the rest is cut. */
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
