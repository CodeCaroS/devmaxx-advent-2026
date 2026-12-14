import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ShopError, type Shop } from './shop.ts';
import { Gone, InvalidToken, QueueUnavailable, type WaitingRoom } from './waiting-room.ts';

const MAX_BODY = 2048;

export type EventInfo = { name: string; saleStart: number; seatCount: number; maxSeats: number; holdMs: number };
export type AppDeps = {
  room: WaitingRoom;
  shop: Shop;
  info: EventInfo;
  clock: () => number;
  ping: () => Promise<unknown>;
  summary: () => Promise<unknown>;
};

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new ShopError(400, 'json_required');
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new ShopError(413, 'body_too_large');
  }
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new ShopError(400, 'invalid_json');
}

const bearer = (req: IncomingMessage) => /^Bearer ([\w.-]{1,600})$/.exec(req.headers.authorization ?? '')?.[1] ?? null;

/** Errors of database, Redis and payment that mean "busy or away, try again", not "the request is wrong". */
const isTransient = (error: unknown) => {
  const { code, message } = error as { code?: string; message?: string };
  return ['55P03', '57014', '53300', '57P01', 'ECONNREFUSED', 'ECONNRESET'].includes(code ?? '') || /timeout|timed out|Connection terminated|not ready|closed|ClientOffline/i.test(message ?? '');
};

export function createApp(d: AppDeps) {
  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      const route = `${req.method} ${path}`;

      if (route === 'GET /healthz') {
        await d.ping();
        return json(res, 200, { ok: true });
      }
      if (route === 'GET /api/event') {
        const now = d.clock();
        return json(res, 200, { ...d.info, serverTime: now, open: now >= d.info.saleStart });
      }
      if (route === 'GET /api/summary') return json(res, 200, await d.summary());
      if (route === 'GET /api/seats') {
        const seats = await d.shop.seatMap();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=1' });
        return res.end(JSON.stringify({ free: seats.filter((s) => s.state === 'free').length, seats }));
      }

      if (route === 'POST /api/queue/join') return json(res, 201, await d.room.join());
      if (route === 'GET /api/queue/status') {
        const ticket = bearer(req);
        if (!ticket) throw new ShopError(401, 'ticket_required');
        return json(res, 200, await d.room.status(ticket));
      }

      if (route === 'POST /api/queue/leave') {
        // Whoever gives up frees the slot for the next visitor; otherwise it stays taken until the admission ends.
        const token = bearer(req);
        const customer = token && d.room.customer(token);
        if (!customer) throw new ShopError(401, 'admission_required');
        await d.room.release(customer);
        return json(res, 200, { ok: true });
      }

      if (route === 'POST /api/holds' || route === 'POST /api/orders') {
        const token = bearer(req);
        const customer = token && d.room.customer(token);
        if (!customer) throw new ShopError(401, 'admission_required');
        const body = await readJson(req);
        if (path === '/api/holds') return json(res, 200, await d.shop.hold(customer, body.seatIds));
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w-]{8,64}$/.test(key)) throw new ShopError(400, 'idempotency_key_required');
        const order = await d.shop.buy(customer, key, body.seatIds);
        // The slot is free for the next visitor; Redis being away must not turn a paid order into an error.
        d.room.release(customer).catch(() => {});
        return json(res, 200, { orderId: order.id, status: order.status, seatIds: order.seatIds, amountCents: order.amountCents });
      }
      json(res, 404, { error: 'not_found' });
    } catch (error) {
      if (error instanceof ShopError) return json(res, error.status, { error: error.code, ...(error.status === 403 ? { opensInMs: Math.max(0, d.info.saleStart - d.clock()) } : {}) });
      if (error instanceof InvalidToken) return json(res, 401, { error: 'invalid_token' });
      if (error instanceof Gone) return json(res, 410, { error: 'not_in_queue' });
      if (error instanceof QueueUnavailable || isTransient(error)) {
        console.error('Dependency unavailable:', (error as Error).message);
        if (!res.headersSent) json(res, 503, { error: 'unavailable' }, { 'retry-after': '1' });
        return;
      }
      console.error(error);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    }
  });
}

/** Stops taking connections, lets running requests finish, then cuts what is left after ms. */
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
