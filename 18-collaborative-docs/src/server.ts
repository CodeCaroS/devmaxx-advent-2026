import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Rooms } from './rooms.ts';

const MAX_BACKLOG = 4 * 1024 * 1024;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

export function createApp({ rooms, health }: { rooms: Rooms; health: () => Promise<void> }) {
  // The browser runs the very same document code as the server.
  const script = (name: string) => stripTypeScriptTypes(read(`./${name}.ts`)).replaceAll(`.ts'`, `.js'`);
  const files: Record<string, [type: string, body: string]> = {
    '/': ['text/html; charset=utf-8', read('../public/index.html')],
    '/page.js': ['text/javascript', read('../public/page.js')],
    '/crdt.js': ['text/javascript', script('crdt')],
    '/session.js': ['text/javascript', script('session')],
  };
  const server = createServer(async (req, res) => {
    const path = URL.parse(req.url ?? '/', 'http://local')?.pathname; // new URL() would throw on "//" and end the process
    if (path === '/health') {
      const ok = await health().then(() => true, () => false);
      return res.writeHead(ok ? 200 : 503).end();
    }
    const file = req.method === 'GET' && path !== undefined && files[path];
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, {
      'content-type': file[0],
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(file[1]);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const alive = new Map<WebSocket, boolean>();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    // A browser sends Origin. Another website must not edit documents through its visitors.
    const { origin, host } = req.headers;
    if (req.url !== '/ws' || (origin !== undefined && URL.parse(origin)?.host !== host)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.set(ws, true);
      // The document itself may be larger than the limit. It counts only once everything has been handed over.
      let limit = Infinity;
      const peer = rooms.connect({
        send(message) {
          // Too slow to keep up: cut it. It reconnects and gets the rest from the log.
          if (ws.bufferedAmount > limit) return ws.terminate();
          ws.send(JSON.stringify(message));
          if (message.t === 'ready' || limit < Infinity) limit = Math.min(limit, ws.bufferedAmount + MAX_BACKLOG);
        },
        close: (reason) => ws.close(1008, reason),
      });
      ws.on('message', (data) =>
        peer.message(data.toString()).catch((error: Error) => {
          console.error('Message failed:', error.message);
          ws.close(1011, 'Try again'); // the client keeps unconfirmed batches and sends them after reconnecting
        }),
      );
      ws.on('pong', () => alive.set(ws, true));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        alive.delete(ws);
        peer.close();
      });
    });
  });
  const heartbeat = setInterval(() => {
    for (const [ws, answered] of alive) {
      if (!answered) ws.terminate();
      else {
        alive.set(ws, false);
        ws.ping();
      }
    }
  }, 15_000);
  server.on('close', () => clearInterval(heartbeat));
  return { server, closeSockets: () => alive.forEach((_, ws) => ws.close(1001, 'Server stopping')) };
}
