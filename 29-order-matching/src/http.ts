import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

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
  /** For answers that come bit by bit. Then the handler returns nothing. */
  res: ServerResponse;
}
export interface Answer {
  status?: number;
  /** A string is sent as it is, everything else as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
}
export type Route = [method: string, path: RegExp, handler: (call: Call) => Promise<Answer | void> | Answer | void];

async function readObject(req: IncomingMessage, maxBody: number) {
  need(req.headers['content-type']?.split(';')[0].trim() === 'application/json', 'Content-Type must be application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
      res.writeHead(status, { 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
      res.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    };
    try {
      const url = URL.parse(req.url ?? '/', 'http://local');
      need(url, 'Invalid address');
      for (const [method, path, handler] of routes) {
        const match = req.method === method && url.pathname.match(path);
        if (!match) continue;
        const answer = await handler({ params: match.slice(1), query: url.searchParams, headers: req.headers, body: () => readObject(req, maxBody), res });
        return answer && send(answer);
      }
      send({ status: 404, body: { error: 'Not found' } });
    } catch (error) {
      if (res.headersSent) return void res.destroy(); // half an answer must not look like a whole one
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
