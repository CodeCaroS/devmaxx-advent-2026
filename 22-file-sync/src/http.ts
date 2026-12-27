import { createServer, type IncomingMessage, type Server } from 'node:http';

/** Thrown anywhere in a handler; becomes the answer. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const need: (ok: unknown, message: string) => asserts ok = (ok, message) => {
  if (!ok) throw new HttpError(400, message);
};

export interface Call {
  params: string[];
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  /** The request body as a JSON object; 400 if it is anything else. */
  body(): Promise<Record<string, unknown>>;
  /** The request body as it is. */
  raw(maxBytes: number): Promise<Buffer>;
}
export interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
export type Route = [method: string, path: RegExp, handler: (call: Call) => Promise<Answer> | Answer];

async function readRaw(req: IncomingMessage, maxBody: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readObject(req: IncomingMessage, maxBody: number) {
  need(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'Content-Type must be application/json');
  const text = (await readRaw(req, maxBody)).toString('utf8');
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, 'Body must be a JSON object');
}

/** A tiny router: first matching route wins, HttpError becomes its status, anything else 503. */
export function createApi(routes: Route[], maxBody = 16 * 1024): Server {
  return createServer(async (req, res) => {
    const send = ({ status = 200, body, headers }: Answer) => {
      if (res.headersSent) return;
      // Unread rest of a refused body: do not reuse this connection.
      if (status === 413) res.setHeader('connection', 'close');
      res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }), ...headers });
      res.end(body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      for (const [method, path, handler] of routes) {
        const match = req.method === method && url.pathname.match(path);
        if (!match) continue;
        return send(await handler({ params: match.slice(1), query: url.searchParams, headers: req.headers, body: () => readObject(req, maxBody), raw: (max) => readRaw(req, max) }));
      }
      send({ status: 404, body: { error: 'Not found' } });
    } catch (error) {
      if (error instanceof HttpError) return send({ status: error.status, body: { error: error.message } });
      console.error((error as Error).message);
      send({ status: 503, body: { error: 'Service unavailable' }, headers: { 'retry-after': '1' } });
    }
  });
}

/** Stops taking connections, lets running requests finish, cuts the rest after ms. */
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

/** Runs step again and again; a failure is logged and never ends the loop. step returns true if there may be more work. */
export function loop(name: string, idleMs: number, step: () => Promise<unknown>) {
  let stopping = false;
  let kicked = false; // a kick during a running step must not get lost
  let wake = () => {};
  const done = (async () => {
    while (!stopping) {
      let more: unknown = false;
      kicked = false;
      try {
        more = await step();
      } catch (error) {
        console.error(`${name} failed:`, (error as Error).message);
      }
      if (more !== true && !kicked && !stopping) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, idleMs);
          wake = () => (clearTimeout(timer), resolve());
        });
      }
    }
  })();
  return {
    kick() {
      kicked = true;
      wake();
    },
    stop() {
      stopping = true;
      wake();
      return done;
    },
  };
}
