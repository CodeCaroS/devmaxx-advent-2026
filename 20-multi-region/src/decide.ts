export type Region = 'eu' | 'us';

export interface Lease {
  holder: Region;
  epoch: number;
  /** Negative: ran out this long ago. By the clock of the witness. */
  remainingMs: number;
  wanted: Region | null;
}
/** What the database of this region is right now. */
export type Role = 'primary' | 'copy' | 'down';
export type Action = 'renew' | 'take' | 'promote' | 'wait';

/** How long a planned handover waits for the last bytes before it counts as an outage. */
export const HANDOVER_GRACE_MS = 10_000;

/** The whole failover logic, without clocks and connections. */
export function decide(region: Region, lease: Lease, role: Role, caughtUp: () => boolean): Action {
  if (lease.holder === region) {
    if (role === 'copy') return 'promote'; // we have just taken over, or crashed in the middle of it
    // A region that cannot write must not hold on to the lease. During a handover it lets the lease run out.
    if (role === 'down' || (lease.wanted && lease.wanted !== region)) return 'wait';
    return 'renew';
  }
  if (lease.remainingMs > 0) return 'wait'; // somebody may still be writing over there
  if (role !== 'copy') return 'wait'; // no usable data here
  if (lease.wanted === region && lease.remainingMs > -HANDOVER_GRACE_MS && !caughtUp()) return 'wait';
  return 'take';
}
