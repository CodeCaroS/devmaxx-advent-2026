// 64-bit IDs: 0 | 41 bits milliseconds since EPOCH_MS | 10 bits worker | 12 bits sequence.
// The top bit stays 0, so the value is a positive Postgres bigint.

export const EPOCH_MS = Date.UTC(2026, 0, 1);
export const TIME_BITS = 41;
export const WORKER_BITS = 10;
export const SEQUENCE_BITS = 12;
export const MAX_TS = 2 ** TIME_BITS - 1; // milliseconds since the epoch
export const MAX_WORKER = 2 ** WORKER_BITS - 1;
export const MAX_SEQUENCE = 2 ** SEQUENCE_BITS - 1;
export const MAX_ID = 2n ** 63n - 1n;

export type Clock = {
  /** Wall clock in milliseconds since 1970 (Date.now). */
  now(): number;
  /** Monotonic clock in milliseconds, unaffected by clock steps (performance.now). */
  mono(): number;
};
export const systemClock: Clock = { now: () => Date.now(), mono: () => performance.now() };

export type IdErrorCode = 'BEFORE_EPOCH' | 'EPOCH_EXHAUSTED' | 'CLOCK_BACKWARDS' | 'OVERLOAD' | 'CEILING' | 'NO_LEASE' | 'LEASE_EXPIRED';

/** A refusal, not a bug: the caller should answer 503 and try again later. */
export class IdError extends Error {
  code: IdErrorCode;
  constructor(code: IdErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type GeneratorOptions = {
  clock: Pick<Clock, 'now'>;
  worker: number;
  epoch?: number;
  /** First millisecond (since epoch) this generator may use: the end of the previous holder of the worker number. */
  notBefore?: number;
  /** Last millisecond (since epoch) this generator may use; the lease promises nothing beyond it. */
  ceiling?: number;
  /** How far the IDs may run ahead of the wall clock before the generator refuses. */
  maxAheadMs?: number;
};

/**
 * Creating an ID is local and synchronous. Time is "logical": it never goes down, and it may run a few
 * milliseconds ahead of the wall clock. That covers both a full sequence (4096 IDs in one ms) and a small
 * step back of the clock without waiting. Beyond maxAheadMs the generator refuses instead of risking a duplicate.
 */
export function createGenerator(options: GeneratorOptions) {
  const { clock, worker, epoch = EPOCH_MS, maxAheadMs = 5 } = options;
  if (!Number.isInteger(worker) || worker < 0 || worker > MAX_WORKER) throw new RangeError(`worker must be 0..${MAX_WORKER}`);
  const workerBits = BigInt(worker) << BigInt(SEQUENCE_BITS);
  let lastTs = options.notBefore ?? 0;
  let sequence = -1; // -1: nothing issued in lastTs yet
  let ceiling = options.ceiling ?? MAX_TS;

  function next(): bigint {
    const now = clock.now() - epoch;
    if (now < 0) throw new IdError('BEFORE_EPOCH', 'The clock is before the epoch');
    if (lastTs - now > maxAheadMs) throw new IdError('CLOCK_BACKWARDS', `The clock is ${lastTs - now} ms behind the last ID`);
    let ts = lastTs;
    let seq = sequence + 1;
    if (now > lastTs) {
      ts = now;
      seq = 0;
    } else if (seq > MAX_SEQUENCE) {
      ts = lastTs + 1; // sequence full: borrow the next millisecond
      seq = 0;
      if (ts - now > maxAheadMs) throw new IdError('OVERLOAD', `More than ${MAX_SEQUENCE + 1} IDs per ms beyond the burst allowance`);
    }
    if (ts > MAX_TS) throw new IdError('EPOCH_EXHAUSTED', 'The 41-bit time range is used up');
    if (ts > ceiling) throw new IdError('CEILING', 'Past the time the lease covers');
    lastTs = ts;
    sequence = seq;
    return (BigInt(ts) << BigInt(WORKER_BITS + SEQUENCE_BITS)) | workerBits | BigInt(seq);
  }

  return {
    next,
    worker,
    /** First millisecond (since epoch) no ID has used; the next holder of this worker must start there. */
    get nextFree() {
      return sequence < 0 ? lastTs : lastTs + 1;
    },
    get ceiling() {
      return ceiling;
    },
    set ceiling(value: number) {
      ceiling = value;
    },
  };
}

export function decode(id: bigint, epoch = EPOCH_MS) {
  if (id < 0n || id > MAX_ID) throw new RangeError('not a 63-bit ID');
  const timestamp = Number(id >> BigInt(WORKER_BITS + SEQUENCE_BITS)) + epoch;
  return {
    timestamp,
    iso: new Date(timestamp).toISOString(),
    worker: Number((id >> BigInt(SEQUENCE_BITS)) & BigInt(MAX_WORKER)),
    sequence: Number(id & BigInt(MAX_SEQUENCE)),
  };
}

/** Accepts only plain decimal digits that fit 63 bits; JSON carries IDs as strings. */
export function parseId(text: string): bigint | null {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(text)) return null;
  const id = BigInt(text);
  return id <= MAX_ID ? id : null;
}
