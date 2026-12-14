import { randomBytes } from 'node:crypto';
import { sign, verify } from './tokens.ts';

export type PollInput = {
  visitor: string;
  now: number;
  /** Queue position to take if the visitor is not queued yet; null = only look. */
  joinScore: string | null;
  /** False before the sale starts: nobody is admitted. */
  admit: boolean;
  ratePerSec: number;
  maxActive: number;
  sessionMs: number;
  staleMs: number;
};
export type PollResult = { activeUntil: number | null; rank: number | null; queued: number };

/** Redis in production. Every method may reject; that is how "Redis down" reaches the waiting room. */
export type QueueStore = {
  poll(input: PollInput): Promise<PollResult>;
  release(visitor: string): Promise<void>;
};

export type WaitingRoomOptions = {
  store: QueueStore;
  secret: string;
  clock: () => number;
  random: () => number;
  saleStart: number;
  ratePerSec: number;
  maxActive: number;
  sessionMs: number; // how long an admission (and its token) lives
  staleMs: number; // a queued visitor who has not polled for this long is skipped
  ticketMs: number;
};

export type Status = {
  state: 'waiting' | 'admitted';
  ticket?: string;
  position: number | null;
  queued: number;
  opensInMs: number;
  pollMs: number | null;
  admission?: string;
  admissionExpiresAt?: number;
};

const RANDOM_RANGE = 1e9; // all scores of visitors who came before the start lie below this

/** The visitor is not in the queue (any more): join again. */
export class Gone extends Error {}
/** Redis is not answering: fail closed, nobody new is admitted or placed. */
export class QueueUnavailable extends Error {}
/** Forged, malformed or expired token. */
export class InvalidToken extends Error {}

export function createWaitingRoom(o: WaitingRoomOptions) {
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

  async function poll(visitor: string, joining: boolean): Promise<Status> {
    const now = o.clock();
    const open = now >= o.saleStart;
    // Fairness: everyone who joins before the start gets a random place, so being fast at 10:00:00
    // gains nothing. Those who join later queue behind them, in order of arrival.
    const joinScore = joining ? String(open ? RANDOM_RANGE + (now - o.saleStart) : o.random() * RANDOM_RANGE) : null;
    const { activeUntil, rank, queued } = await o.store
      .poll({ visitor, now, joinScore, admit: open, ratePerSec: o.ratePerSec, maxActive: o.maxActive, sessionMs: o.sessionMs, staleMs: o.staleMs })
      .catch((error) => Promise.reject(new QueueUnavailable((error as Error).message)));
    const base = { queued, opensInMs: Math.max(0, o.saleStart - now) };
    if (activeUntil !== null) {
      const admission = sign({ t: 'a', v: visitor, exp: activeUntil }, o.secret);
      return { ...base, state: 'admitted', position: 0, pollMs: null, admission, admissionExpiresAt: activeUntil };
    }
    if (rank === null) throw new Gone();
    // The server sets the pace: far back in the line means rarely, and the jitter spreads the herd.
    const wait = open ? (rank / o.ratePerSec) * 1000 / 4 : base.opensInMs;
    const pollMs = Math.round(clamp(wait, 1000, 10_000) * (0.75 + 0.5 * o.random()));
    return { ...base, state: 'waiting', position: rank + 1, pollMs };
  }

  return {
    async join(): Promise<Status> {
      const visitor = randomBytes(12).toString('base64url');
      const status = await poll(visitor, true);
      return { ...status, ticket: sign({ t: 'q', v: visitor, exp: o.clock() + o.ticketMs }, o.secret) };
    },
    /** Throws InvalidToken for a bad ticket, Gone when the queue no longer knows the visitor. */
    async status(ticket: string): Promise<Status> {
      const claims = verify(ticket, o.secret, 'q', o.clock());
      if (!claims) throw new InvalidToken();
      return poll(claims.v, false);
    },
    /** The buyer's identity from an admission token, or null. Needs no Redis, so buying works while Redis is down. */
    customer(admission: string): string | null {
      return verify(admission, o.secret, 'a', o.clock())?.v ?? null;
    },
    async release(visitor: string) {
      await o.store.release(visitor).catch((error) => Promise.reject(new QueueUnavailable((error as Error).message)));
    },
    open: () => o.clock() >= o.saleStart,
  };
}
export type WaitingRoom = ReturnType<typeof createWaitingRoom>;
