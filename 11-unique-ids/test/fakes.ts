import type { LeaseStore } from '../src/lease.ts';
import { EPOCH_MS } from '../src/snowflake.ts';

/** wall and mono move together with advance(); stepWall() is a clock step (NTP, VM resume) that mono does not see. */
export function fakeClock(startMsSinceEpoch = 1_000_000) {
  const c = {
    wall: EPOCH_MS + startMsSinceEpoch,
    monoMs: 5_000,
    now: () => c.wall,
    mono: () => c.monoMs,
    advance(ms: number) {
      c.wall += ms;
      c.monoMs += ms;
    },
    stepWall(ms: number) {
      c.wall += ms;
    },
    /** Milliseconds since the epoch, as the generator sees them. */
    get sinceEpoch() {
      return c.wall - EPOCH_MS;
    },
  };
  return c;
}

/** The same rules as the Postgres table, with a clock of its own (the "database clock"). */
export function memoryLeaseStore(dbNow: () => number): LeaseStore {
  const rows = Array.from({ length: 1024 }, (_, worker) => ({ worker, owner: null as string | null, expires: 0, floor: 0 }));
  return {
    async acquire(owner, ttlMs, newFloorTs) {
      const row = rows.filter((r) => r.expires <= dbNow()).sort((a, b) => a.expires - b.expires || a.worker - b.worker)[0];
      if (!row) return null;
      const previous = row.floor;
      Object.assign(row, { owner, expires: dbNow() + ttlMs, floor: Math.max(row.floor, newFloorTs) });
      return { worker: row.worker, floorTs: previous };
    },
    async renew(worker, owner, ttlMs, newFloorTs) {
      const row = rows[worker];
      if (row.owner !== owner) return false;
      Object.assign(row, { expires: dbNow() + ttlMs, floor: Math.max(row.floor, newFloorTs) });
      return true;
    },
    async release(worker, owner, floorTs) {
      const row = rows[worker];
      if (row.owner === owner) Object.assign(row, { owner: null, expires: dbNow(), floor: floorTs });
    },
  };
}
