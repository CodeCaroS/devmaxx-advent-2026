import type { Rides, Ride } from './db.ts';
import type { Claims, Geo } from './redis-geo.ts';

export interface MatcherConfig {
  radiiM: number[]; // searched in this order: the first radius with a usable driver wins
  offerMs: number; // how long a driver has to answer
  retryMs: number; // wait before searching again when nobody was free
  leaseMs: number; // a ride whose handler died is picked up again after this
  requestTtlMs: number; // a request nobody could serve is cancelled after this
  candidates: number;
}

export interface MatcherDeps {
  rides: Rides;
  geo: Geo;
  claims: Claims;
  config: MatcherConfig;
  now?: () => number;
}

/**
 * Matching is a loop over database rows, not a task living in one process. Every replica calls tick();
 * `claimDue` hands each open ride to exactly one of them and pushes its wake time back by a lease.
 * If a replica dies in the middle, the lease runs out and another replica continues. Nothing else is needed.
 */
export function createMatcher({ rides, geo, claims, config, now = Date.now }: MatcherDeps) {
  const stats = { offers: 0, expired: 0, noDriver: 0, errors: 0 };

  async function advance(ride: Ride) {
    if (ride.status === 'offered') {
      // Only due offers reach here. A driver who answered in the meantime changed the row, so this finds nothing.
      const driver = await rides.expireOffer(ride.id);
      if (!driver) return;
      stats.expired++;
      await claims.release(driver, ride.id).catch(() => {}); // the claim would expire on its own
    }
    if (now() - Date.parse(ride.createdAt) > config.requestTtlMs) {
      stats.noDriver++;
      await rides.move(ride.id, 'cancel', undefined, 'no_driver');
      return;
    }
    const declined = await rides.declined(ride.id);
    for (const radius of config.radiiM) {
      const found = (await geo.search(ride.lat, ride.lon, radius, config.candidates)).filter((d) => !declined.has(d.id));
      const busy = await rides.busy(found.map((d) => d.id));
      for (const { id: driver } of found) {
        if (busy.has(driver)) continue;
        // One offer per driver: whoever sets the claim first owns this driver until it expires or is released.
        if (!(await claims.claim(driver, ride.id, config.offerMs))) continue;
        if (await rides.offer(ride.id, driver, config.offerMs)) {
          stats.offers++;
        } else {
          await claims.release(driver, ride.id); // cancelled in the meantime
        }
        return;
      }
    }
    await rides.reschedule(ride.id, config.retryMs);
  }

  /** Runs one round over all due rides. Errors only delay a ride until its lease runs out. */
  async function tick(limit = 25): Promise<number> {
    const due = await rides.claimDue(limit, config.leaseMs);
    await Promise.all(due.map((ride) => advance(ride).catch((error) => {
      stats.errors++;
      console.error(`Matching ride ${ride.id} failed, retried after the lease:`, error.message);
    })));
    return due.length;
  }

  return { tick, stats };
}
