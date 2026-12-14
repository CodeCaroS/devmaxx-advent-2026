import { createGenerator, EPOCH_MS, IdError, type Clock } from './snowflake.ts';

/**
 * Worker numbers are leased from a shared table. All times in the table are the database's own clock;
 * floorTs is the first millisecond (since epoch) the next holder of a worker number may use.
 */
export type LeaseStore = {
  /** Takes a free or expired worker number (least recently used first) and records newFloorTs. Null if none is free. */
  acquire(owner: string, ttlMs: number, newFloorTs: number): Promise<{ worker: number; floorTs: number } | null>;
  /** False if the worker number belongs to someone else now. */
  renew(worker: number, owner: string, ttlMs: number, newFloorTs: number): Promise<boolean>;
  release(worker: number, owner: string, floorTs: number): Promise<void>;
};

export type IdSourceOptions = {
  store: LeaseStore;
  clock: Clock;
  owner: string;
  /** Lease length in the database. */
  ttlMs?: number;
  /** The process stops this long before the lease can expire for others (clock rate error, pauses, request delay). */
  safetyMs?: number;
  epoch?: number;
  maxAheadMs?: number;
};

export type IdSource = ReturnType<typeof createIdSource>;

/**
 * next() is purely local. The lease only has to be renewed in the background (tick), and a process that cannot
 * renew stops by itself: it checks a monotonic and a wall-clock deadline, both measured from the moment the
 * request was SENT, so a slow answer only makes the deadline earlier.
 */
export function createIdSource({ store, clock, owner, ttlMs = 15_000, safetyMs = 3_000, epoch = EPOCH_MS, maxAheadMs }: IdSourceOptions) {
  if (safetyMs >= ttlMs) throw new RangeError('safetyMs must be below ttlMs');
  let held: { worker: number; gen: ReturnType<typeof createGenerator>; monoDeadline: number; wallDeadline: number } | null = null;

  const valid = () => held !== null && clock.mono() < held.monoDeadline && clock.now() < held.wallDeadline;

  function next(): bigint {
    if (!held) throw new IdError('NO_LEASE', 'No worker number leased');
    // The wall clock deadline also catches a paused process: a monotonic clock may stand still while paused.
    if (!valid()) throw new IdError('LEASE_EXPIRED', 'The lease may have expired for others');
    return held.gen.next();
  }

  /** Acquires a worker number if there is none, otherwise renews. Rejects when the store is unreachable. */
  async function tick(): Promise<'acquired' | 'renewed' | 'lost' | 'full'> {
    const mono0 = clock.mono();
    const wall0 = clock.now();
    // The process promises not to use a timestamp beyond this; the next holder starts after it, even after a crash.
    const wanted = wall0 - epoch + ttlMs;
    if (!held) {
      const got = await store.acquire(owner, ttlMs, wanted + 1);
      if (!got) return 'full';
      held = {
        worker: got.worker,
        gen: createGenerator({ clock, worker: got.worker, epoch, notBefore: got.floorTs, ceiling: wanted, maxAheadMs }),
        monoDeadline: mono0 + ttlMs - safetyMs,
        wallDeadline: wall0 + ttlMs - safetyMs,
      };
      return 'acquired';
    }
    const current = held;
    const ceiling = Math.max(current.gen.ceiling, wanted); // never lower, even if the clock stepped back
    if (!(await store.renew(current.worker, owner, ttlMs, ceiling + 1))) {
      held = null; // someone else has the number: stop now, do not wait for the deadline
      return 'lost';
    }
    current.gen.ceiling = ceiling;
    current.monoDeadline = mono0 + ttlMs - safetyMs;
    current.wallDeadline = wall0 + ttlMs - safetyMs;
    return 'renewed';
  }

  /** Graceful stop: hands the number back together with the exact first free millisecond. */
  async function release() {
    const current = held;
    held = null;
    if (current) await store.release(current.worker, owner, current.gen.nextFree);
  }

  return {
    next,
    tick,
    release,
    get worker() {
      return held?.worker ?? null;
    },
    get ready() {
      return valid();
    },
    remainingMs: () => (held ? Math.max(0, Math.round(held.monoDeadline - clock.mono())) : 0),
  };
}
