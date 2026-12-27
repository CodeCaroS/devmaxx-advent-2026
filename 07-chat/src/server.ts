import { hostname } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { ID, type createHub, type Store } from './chat.ts';
import { issueToken, verifyToken } from './token.ts';

export type AppOptions = {
  hub: ReturnType<typeof createHub>;
  store: Store;
  secret: string;
  origins: string[];
  devTokens: boolean;
  now?: () => number;
  maxConnections?: number;
  maxPayload?: number;
};

const MAX_BODY = 8192;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any | null> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return null;
  }
  try {
    const value = JSON.parse(body);
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}

export function createApp(o: AppOptions) {
  const now = o.now ?? Date.now;
  const maxConnections = o.maxConnections ?? 10_000;
  const sockets = new Map<WebSocket, { alive: boolean }>();
  // The limit is on the frame size; a message body is at most 4,000 characters, so this is generous.
  const wss = new WebSocketServer({ noServer: true, maxPayload: o.maxPayload ?? 16 * 1024 });

  const auth = (req: IncomingMessage) => {
    const header = req.headers.authorization ?? '';
    return header.startsWith('Bearer ') ? verifyToken(o.secret, header.slice(7), now()) : null;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const path = url.pathname;
      if (path === '/health' && req.method === 'GET') {
        await o.store.ping();
        return json(res, 200, { ok: true });
      }
      if (path === '/stats' && req.method === 'GET') return json(res, 200, o.hub.stats());
      if (path === '/api/token' && req.method === 'POST') {
        // Anyone can get a token for any name: only for local trials (DEV_TOKENS=1). A real login belongs here.
        if (!o.devTokens) return json(res, 404, { error: 'Not found' });
        const body = await readJson(req);
        if (!body || typeof body.user !== 'string' || !ID.test(body.user)) return json(res, 400, { error: 'Send JSON {"user": "name"}' });
        return json(res, 200, { token: issueToken(o.secret, body.user, now()) });
      }

      const user = auth(req);
      if (!path.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
      if (!user) return json(res, 401, { error: 'Missing or invalid token' });

      if (path === '/api/conversations' && req.method === 'POST') {
        const body = await readJson(req);
        const members: unknown = body?.members;
        if (!body || typeof body.id !== 'string' || !ID.test(body.id) || !Array.isArray(members) || members.length < 2 || members.length > 50 || !members.every((m) => typeof m === 'string' && ID.test(m))) {
          return json(res, 400, { error: 'Send JSON {"id": "...", "members": ["a", "b", ...]} with 2 to 50 members' });
        }
        const unique = [...new Set(members as string[])];
        if (unique.length < 2) return json(res, 400, { error: 'Send at least 2 different members' });
        if (!unique.includes(user)) return json(res, 403, { error: 'You must be a member yourself' });
        return (await o.store.createConversation(body.id, unique)) ? json(res, 201, { id: body.id, members: unique }) : json(res, 409, { error: 'Conversation exists' });
      }

      const match = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
      if (match && req.method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 100);
        if (!ID.test(match[1]) || !Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) return json(res, 400, { error: 'after >= 0, 1 <= limit <= 500' });
        // Unknown conversation and foreign conversation look the same.
        if (!(await o.store.positions(match[1], user))) return json(res, 403, { error: 'Not a member' });
        return json(res, 200, { messages: await o.store.fetchAfter(match[1], after, limit) });
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.on('error', () => {});
    // Nobody catches an exception here, it would end the process. "GET //" is enough for new URL() to throw.
    const url = URL.parse(req.url ?? '/', 'http://local');
    if (url?.pathname !== '/ws') return refuse('404 Not Found');
    // Browsers always send Origin and a page on another site could open this socket with the user's token.
    // Clients that are not browsers send none; they hold the token anyway.
    const origin = req.headers.origin;
    if (origin !== undefined && !o.origins.includes(origin)) return refuse('403 Forbidden');
    // The token is in the query string because a browser cannot set headers on a WebSocket. Do not log it.
    const user = verifyToken(o.secret, url.searchParams.get('token') ?? '', now());
    if (!user) return refuse('401 Unauthorized');
    if (sockets.size >= maxConnections) return refuse('503 Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const state = { alive: true };
      sockets.set(ws, state);
      const session = o.hub.attach(user, {
        send: (text) => ws.send(text),
        buffered: () => ws.bufferedAmount,
        close: (code, reason) => ws.close(code, reason),
      });
      // Tells the client (and the load script) which replica it landed on.
      ws.send(JSON.stringify({ t: 'hello', user, replica: hostname() }));
      ws.on('pong', () => void (state.alive = true));
      ws.on('message', (data, isBinary) => (isBinary ? ws.close(1003, 'text only') : session.message(data.toString())));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        sockets.delete(ws);
        session.close();
      });
    });
  });

  return {
    server,
    connections: () => sockets.size,
    /** Every interval: a socket that did not answer the last ping is dead (tunnel, switched off phone) and is dropped. */
    heartbeat() {
      for (const [ws, state] of sockets) {
        if (!state.alive) ws.terminate();
        else {
          state.alive = false;
          ws.ping();
        }
      }
    },
    closeSockets() {
      for (const ws of sockets.keys()) ws.close(1001, 'server stopping');
    },
  };
}
