import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WebSocketServer, type WebSocket } from 'ws';
import { createBucket } from './bucket.ts';
import { createApi, HttpError, need, type Call } from './http.ts';
import type { Hub } from './hub.ts';
import type { Log } from './log.ts';

const ROOM = '[a-z0-9-]{1,40}';
const isName = (v: unknown): v is string => typeof v === 'string' && /^[\p{L}\p{N}_ -]{1,30}$/u.test(v) && v === v.trim();
const page = (name: string, type: string) => {
  const body = readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  return () => ({ body, headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff' } });
};

export function createApp({ hub, log, modToken, slowModeMs = 1000, maxBacklog = 1024 * 1024 }: { hub: Hub; log: Log; modToken: string; slowModeMs?: number; maxBacklog?: number }) {
  const moderator = ({ headers }: Call) => {
    const [given, wanted] = [Buffer.from(headers.authorization ?? ''), Buffer.from(`Bearer ${modToken}`)];
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new HttpError(401, 'Moderators only');
  };
  const server = createApi([
    ['GET', /^\/$/, page('index.html', 'text/html')],
    ['GET', /^\/page\.js$/, page('page.js', 'text/javascript')],
    ['GET', /^\/health$/, async () => (await log.ping(), { body: { viewers: hub.viewers() } })],
    ['DELETE', new RegExp(`^/rooms/(${ROOM})/messages/(\\d{1,15}-\\d{1,9})$`), async (call) => {
      moderator(call);
      await log.remove(call.params[0], call.params[1]);
      return { status: 204 };
    }],
    ['POST', new RegExp(`^/rooms/(${ROOM})/bans$`), async (call) => {
      moderator(call);
      const { user } = await call.body();
      need(isName(user), 'user required');
      await log.ban(call.params[0], user);
      return { status: 204 };
    }],
  ]);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const alive = new Map<WebSocket, boolean>();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    const url = URL.parse(req.url ?? '/', 'http://local'); // new URL would throw for "//", and nobody catches that here
    if (!url) return refuse('400 Bad Request');
    const [room, user, after] = ['room', 'user', 'after'].map((name) => url.searchParams.get(name));
    const { origin, host } = req.headers;
    // Browsers send Origin. Another website must not chat in the name of its visitors.
    if (origin !== undefined && URL.parse(origin)?.host !== host) return refuse('403 Forbidden');
    if (url.pathname !== '/ws' || !room || !new RegExp(`^${ROOM}$`).test(room) || !isName(user) || (after !== null && !/^\d{1,15}-\d{1,9}$/.test(after))) return refuse('400 Bad Request');
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.set(ws, true);
      let leave = () => {};
      let closed = false;
      const wait = createBucket(slowModeMs);
      const answer = (message: object) => ws.send(JSON.stringify(message));
      ws.on('message', async (data) => {
        let message: any;
        try {
          message = JSON.parse(data.toString());
        } catch {}
        const { key, text } = message ?? {};
        if (typeof key !== 'string' || !/^[\w-]{8,40}$/.test(key) || typeof text !== 'string' || !text.trim() || text.length > 500) return ws.close(1008, 'Invalid message');
        const waitMs = wait();
        if (waitMs) return answer({ refused: key, reason: 'too-fast', waitMs });
        try {
          const id = await log.send(room, user, text.trim(), key);
          answer(id === 'banned' ? { refused: key, reason: 'banned' } : { stored: key });
        } catch (error) {
          console.error('Sending failed:', (error as Error).message);
          answer({ refused: key, reason: 'busy', waitMs: 1000 }); // again with the same key, so it cannot appear twice
        }
      });
      ws.on('pong', () => alive.set(ws, true));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        closed = true;
        alive.delete(ws);
        leave();
      });
      hub
        .join(room, {
          send(frame) {
            // Too slow for this chat. Memory must not grow for it: cut it, it comes back and gets the rest from the log.
            if (ws.bufferedAmount > maxBacklog) ws.terminate();
            else ws.send(frame, { binary: false });
          },
        }, after, () => closed)
        .then((left) => (closed ? left() : (leave = left)))
        .catch((error) => {
          console.error('Joining failed:', error.message);
          ws.close(1013, 'Try again');
        });
    });
  });
  // A phone that lost its network says nothing. Asking is the only way to notice.
  const heartbeat = setInterval(() => {
    for (const [ws, answered] of alive) {
      if (!answered) ws.terminate();
      else {
        alive.set(ws, false);
        ws.ping();
      }
    }
  }, 20_000);
  server.on('close', () => clearInterval(heartbeat));
  /** Says goodbye. Whoever does not answer, like a phone without a network, is cut off so that it cannot hold up the stop. */
  function closeSockets(graceMs = 2000) {
    for (const ws of alive.keys()) ws.close(1001, 'Server stopping');
    setTimeout(() => alive.forEach((_, ws) => ws.terminate()), graceMs).unref();
  }
  return { server, closeSockets };
}
