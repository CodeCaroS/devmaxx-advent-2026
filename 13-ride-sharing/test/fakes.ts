import type { Change, Ride, Rides } from '../src/db.ts';
import { haversineM } from '../src/geo.ts';
import type { Claims, Geo } from '../src/redis-geo.ts';
import { ACTIVE, OPEN, TRANSITIONS } from '../src/state.ts';

export function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}
type Clock = ReturnType<typeof fakeClock>;

/** In-memory stand-ins that follow the same rules as the SQL and the Lua scripts. */
export function fakeGeo(clock: Clock, staleMs = 15_000): Geo & { down: boolean } {
  const drivers = new Map<string, { lat: number; lon: number; ts: number; seen: number }>();
  const geo = {
    down: false,
    async ping(id: string, lat: number, lon: number, ts: number) {
      if (geo.down) throw new Error('redis down');
      const old = drivers.get(id);
      if (old && old.ts >= ts) return false;
      drivers.set(id, { lat, lon, ts, seen: clock.now() });
      return true;
    },
    async search(lat: number, lon: number, radiusM: number, limit: number) {
      if (geo.down) throw new Error('redis down');
      return [...drivers].filter(([, d]) => d.seen >= clock.now() - staleMs)
        .map(([id, d]) => ({ id, distanceM: haversineM(lat, lon, d.lat, d.lon) }))
        .filter((d) => d.distanceM <= radiusM)
        .sort((a, b) => a.distanceM - b.distanceM)
        .slice(0, limit);
    },
    async remove(id: string) {
      drivers.delete(id);
    },
    async sweep() {
      return 0;
    },
  };
  return geo;
}

export function fakeClaims(clock: Clock): Claims & { held: Map<string, { owner: string; until: number }> } {
  const held = new Map<string, { owner: string; until: number }>();
  const live = (driver: string) => (held.get(driver) && held.get(driver)!.until > clock.now() ? held.get(driver)! : null);
  return {
    held,
    async claim(driver, owner, ttlMs) {
      if (live(driver)) return false;
      held.set(driver, { owner, until: clock.now() + ttlMs });
      return true;
    },
    async release(driver, owner) {
      if (live(driver)?.owner === owner) held.delete(driver);
    },
    async holder(driver) {
      return live(driver)?.owner ?? null;
    },
  };
}

export function fakeRides(clock: Clock): Rides & { rows: Map<string, Ride & { wake: number; expires: number }>; declines: Map<string, Set<string>> } {
  const rows = new Map<string, Ride & { wake: number; expires: number }>();
  const declines = new Map<string, Set<string>>();
  const view = (r: Ride & { wake: number; expires: number }): Ride => ({
    ...r,
    offerExpiresAt: r.status === 'offered' ? new Date(r.expires).toISOString() : null,
  });
  const check = (id: string, from: string[], extra = true): Change | null => {
    const r = rows.get(id);
    return !r ? 'missing' : from.includes(r.status) && extra ? null : 'conflict';
  };
  const release = (r: Ride & { wake: number; expires: number }) => {
    const driver = r.offeredDriver!;
    declines.get(r.id)!.add(driver);
    Object.assign(r, { status: 'requested', offeredDriver: null, wake: clock.now() });
    return driver;
  };
  return {
    rows,
    declines,
    async create(id, riderId, lat, lon) {
      const r = { id, riderId, lat, lon, status: 'requested' as const, driverId: null, offeredDriver: null, offerExpiresAt: null, cancelReason: null, createdAt: new Date(clock.now()).toISOString(), wake: clock.now(), expires: 0 };
      rows.set(id, r);
      declines.set(id, new Set());
      return view(r);
    },
    async get(id) {
      return rows.has(id) ? view(rows.get(id)!) : null;
    },
    async claimDue(limit, leaseMs) {
      const due = [...rows.values()].filter((r) => OPEN.includes(r.status) && r.wake <= clock.now()).slice(0, limit);
      for (const r of due) r.wake = clock.now() + leaseMs;
      return due.map(view);
    },
    async declined(id) {
      return new Set(declines.get(id));
    },
    async busy(ids) {
      return new Set([...rows.values()].filter((r) => ACTIVE.includes(r.status) && ids.includes(r.driverId!)).map((r) => r.driverId!));
    },
    async offer(id, driver, ms) {
      if (check(id, TRANSITIONS.offer.from)) return false;
      Object.assign(rows.get(id)!, { status: 'offered', offeredDriver: driver, expires: clock.now() + ms, wake: clock.now() + ms });
      return true;
    },
    async expireOffer(id) {
      const r = rows.get(id);
      return r && r.status === 'offered' && r.expires <= clock.now() ? release(r) : null;
    },
    async decline(id, driver) {
      const r = rows.get(id);
      return check(id, ['offered'], r?.offeredDriver === driver) ?? (release(r!), { ride: view(r!) });
    },
    async accept(id, driver) {
      const r = rows.get(id);
      const bad = check(id, ['offered'], r?.offeredDriver === driver && r.expires > clock.now());
      if (bad) return bad;
      if ([...rows.values()].some((o) => o.driverId === driver && ACTIVE.includes(o.status))) return 'conflict'; // the unique index
      Object.assign(r!, { status: 'accepted', driverId: driver });
      return { ride: view(r!) };
    },
    async move(id, action, driver, reason) {
      const r = rows.get(id);
      const bad = check(id, TRANSITIONS[action].from, !driver || r?.driverId === driver);
      if (bad) return bad;
      Object.assign(r!, { status: TRANSITIONS[action].to, cancelReason: action === 'cancel' ? (reason ?? null) : null });
      return { ride: view(r!) };
    },
    async reschedule(id, ms) {
      rows.get(id)!.wake = clock.now() + ms;
    },
    async offerFor(driver) {
      const r = [...rows.values()].find((o) => o.offeredDriver === driver && o.status === 'offered' && o.expires > clock.now());
      return r ? view(r) : null;
    },
    async doubleAssignments() {
      return 0;
    },
    async purge() {
      return 0;
    },
  };
}
