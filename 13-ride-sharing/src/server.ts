import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Change, Rides } from './db.ts';
import { validPoint } from './geo.ts';
import { nearestFree } from './matcher.ts';
import type { Claims, Geo } from './redis-geo.ts';

const MAX_BODY = 1024;
const MAX_RADIUS_M = 10_000;
const MAX_FUTURE_MS = 60_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class BadRequest extends Error {}

export interface ServerDeps {
  rides: Rides;
  geo: Geo;
  claims: Claims;
  /** Called after a new request is stored, so matching starts at once instead of at the next tick. */
  kick: () => void;
  stats: () => unknown;
  now?: () => number;
}

function json(res: ServerResponse, status: number, body?: unknown) {
  if (body === undefined) {
    res.writeHead(status, { 'cache-control': 'no-store' });
    return res.end();
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-length'] === '0' || (req.method === 'POST' && !req.headers['content-type'] && !req.headers['content-length'])) return {};
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new BadRequest('Content-Type must be application/json');
  req.setEncoding('utf8');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > MAX_BODY) throw new BadRequest('Body too large');
  }
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new BadRequest('Body must be a JSON object');
}

const need = (ok: boolean, message: string) => {
  if (!ok) throw new BadRequest(message);
};

export function createApp({ rides, geo, claims, kick, stats, now = Date.now }: ServerDeps) {
  // A lost Redis claim must not break an answer: the database decides, the claim is only cleanup.
  const releaseQuietly = (driverId: string | null, rideId: string) =>
    driverId ? claims.release(driverId, rideId).catch(() => {}) : undefined;

  function answer(res: ServerResponse, change: Change) {
    if (change === 'missing') return json(res, 404, { error: 'No such ride' });
    if (change === 'conflict') return json(res, 409, { error: 'Not allowed in the current state of the ride' });
    return json(res, 200, change.ride);
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname;
      const method = req.method;
      let m: RegExpMatchArray | null;

      if (path === '/health' && method === 'GET') {
        await rides.ping();
        return json(res, 200, { ok: true });
      }
      if (path === '/stats' && method === 'GET') return json(res, 200, stats());
      if (path === '/audit' && method === 'GET') return json(res, 200, { overlappingDriverRides: await rides.doubleAssignments() });

      if (path === '/drivers/nearby' && method === 'GET') {
        // Number('') is 0: an empty value must not turn into the point (0, 0).
        const lat = Number(url.searchParams.get('lat') || NaN);
        const lon = Number(url.searchParams.get('lon') || NaN);
        const radius = Number(url.searchParams.get('radius') ?? 1000);
        const limit = Number(url.searchParams.get('limit') ?? 10);
        need(url.searchParams.has('lat') && url.searchParams.has('lon') && validPoint(lat, lon), 'lat (+-85) and lon (-180..180) required');
        need(radius > 0 && radius <= MAX_RADIUS_M, `radius must be 1..${MAX_RADIUS_M} m`);
        need(Number.isInteger(limit) && limit >= 1 && limit <= 50, 'limit must be 1..50');
        const drivers: { id: string; distanceM: number }[] = [];
        for await (const d of nearestFree(geo, rides, lat, lon, radius, limit)) {
          drivers.push({ id: d.id, distanceM: Math.round(d.distanceM) });
          if (drivers.length === limit) break;
        }
        return json(res, 200, { drivers });
      }

      if ((m = path.match(/^\/drivers\/([^/]+)\/(location|offline|offer)$/))) {
        const [, id, what] = m;
        need(ID.test(id), 'Invalid driver id');
        if (what === 'location' && method === 'POST') {
          const { lat, lon, ts } = await readBody(req);
          need(validPoint(lat, lon), 'lat (+-85) and lon (-180..180) required');
          // A far-future timestamp would make every later, honest ping look "old", so it is refused.
          need(Number.isSafeInteger(ts) && (ts as number) > 0 && (ts as number) <= now() + MAX_FUTURE_MS, 'ts must be a ms timestamp, at most 60 s ahead');
          return json(res, 200, { applied: await geo.ping(id, lat as number, lon as number, ts as number) });
        }
        if (what === 'offline' && method === 'POST') {
          await geo.remove(id);
          return json(res, 204);
        }
        if (what === 'offer' && method === 'GET') {
          // Most polls end here: no claim in Redis, no offer, no database read.
          if (!(await claims.holder(id))) return json(res, 204);
          const ride = await rides.offerFor(id);
          if (!ride) return json(res, 204);
          return json(res, 200, { rideId: ride.id, pickup: { lat: ride.lat, lon: ride.lon }, expiresAt: ride.offerExpiresAt });
        }
      }

      if (path === '/rides' && method === 'POST') {
        const { riderId, lat, lon } = await readBody(req);
        need(typeof riderId === 'string' && ID.test(riderId), 'riderId required');
        need(validPoint(lat, lon), 'lat (+-85) and lon (-180..180) required');
        const ride = await rides.create(randomUUID(), riderId as string, lat as number, lon as number);
        kick();
        return json(res, 201, ride);
      }

      if ((m = path.match(/^\/rides\/([^/]+)(?:\/(accept|decline|pickup|complete|cancel))?$/))) {
        const [, id, action] = m;
        need(UUID.test(id), 'Invalid ride id');
        if (!action && method === 'GET') {
          const ride = await rides.get(id);
          return ride ? json(res, 200, ride) : json(res, 404, { error: 'No such ride' });
        }
        if (action && method === 'POST') {
          const body = await readBody(req);
          if (action === 'cancel') {
            const change = await rides.move(id, 'cancel', undefined, 'rider');
            if (typeof change === 'object') await releaseQuietly(change.ride.offeredDriver, id); // an open offer ends now
            return answer(res, change);
          }
          need(typeof body.driverId === 'string' && ID.test(body.driverId), 'driverId required');
          const driverId = body.driverId as string;
          if (action === 'accept' || action === 'decline') {
            const change = await (action === 'accept' ? rides.accept(id, driverId) : rides.decline(id, driverId));
            if (change !== 'missing' && change !== 'conflict') await releaseQuietly(driverId, id);
            return answer(res, change);
          }
          return answer(res, await rides.move(id, action, driverId));
        }
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof BadRequest) return json(res, 400, { error: error.message });
      console.error((error as Error).message);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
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
