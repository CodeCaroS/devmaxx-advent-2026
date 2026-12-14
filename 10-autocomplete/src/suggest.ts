import { createHash, randomBytes } from 'node:crypto';
import { buildIndex, EMPTY_INDEX, type Entry, type PrefixIndex } from './prefix-index.ts';
import { type Blocklist, looksPrivate, MAX_TERM, normalise, queryKey } from './text.ts';

export type TermRow = { term: string; score: number; scoredAt: number; hits: number };

export type Database = {
  /** A page of terms with at least minHits searches, ordered by term, starting after `after`. */
  loadTerms(minHits: number, after: string, limit: number): Promise<TermRow[]>;
  /** Adds the counts in one statement (and decays the stored scores up to now). */
  addSearches(counts: Map<string, number>): Promise<void>;
};

export type Options = {
  db: Database;
  blocklist: () => Blocklist; // read again on every rebuild, so a changed list needs no restart
  clock?: () => number;
  /** A term needs this many searches before anyone else sees it. */
  minHits: number;
  halfLifeMs: number;
  k?: number;
  pageSize?: number;
  /** Most distinct terms and (client, term) pairs held in memory between two flushes. */
  maxPending?: number;
};

/** Score after decay: it halves every half-life, so a term that stops being searched fades out. */
export const decay = (score: number, ageMs: number, halfLifeMs: number) => score * 0.5 ** (Math.max(0, ageMs) / halfLifeMs);

/** Longest time the event loop waited for a timer while `work` ran. */
export async function withLoopLag<R>(work: () => Promise<R>): Promise<{ result: R; maxLagMs: number }> {
  let last = performance.now();
  let max = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 2);
    last = now;
  }, 2);
  try {
    const result = await work();
    max = Math.max(max, performance.now() - last - 2); // a stall that lasts to the very end has no tick left to show it
    return { result, maxLagMs: max };
  } finally {
    clearInterval(probe);
  }
}

export function createSuggest({ db, blocklist, clock = Date.now, minHits, halfLifeMs, k = 10, pageSize = 2000, maxPending = 50_000 }: Options) {
  let index: PrefixIndex | null = null; // swapped as one reference: a request sees the old or the new index, never half
  let blocked: Blocklist = blocklist();
  const stats = {
    builds: 0,
    buildFailures: 0,
    lastError: null as string | null,
    lastBuild: null as null | { at: number; ms: number; maxLagMs: number; terms: number; keys: number; lists: number },
    suggests: 0,
    searchesAccepted: 0,
    searchesRejected: 0,
    searchesDropped: 0,
    flushedTerms: 0,
    flushFailures: 0,
  };

  /** Reads the table page by page (each await is a turn for the event loop), then builds, then swaps. */
  async function rebuild(): Promise<void> {
    try {
      const list = blocklist();
      const { result, maxLagMs } = await withLoopLag(async () => {
        const now = clock();
        const entries: Entry[] = [];
        for (let after = ''; ; ) {
          const rows = await db.loadTerms(minHits, after, pageSize);
          for (const row of rows) {
            if (!list(row.term)) entries.push({ term: row.term, score: decay(row.score, now - row.scoredAt, halfLifeMs) });
          }
          if (rows.length < pageSize) break;
          after = rows[rows.length - 1].term;
        }
        return buildIndex(entries, { k });
      });
      index = result;
      blocked = list;
      stats.builds++;
      stats.lastError = null;
      stats.lastBuild = { at: clock(), ms: result.info.buildMs, maxLagMs, terms: result.info.terms, keys: result.info.keys, lists: result.info.lists };
    } catch (error) {
      // The last index stays in place. A database outage makes suggestions stale, not unavailable.
      stats.buildFailures++;
      stats.lastError = (error as Error).message;
      throw error;
    }
  }

  /** null until the first build has worked: the caller answers 503 and nginx tries another replica. */
  function suggest(query: string): { prefix: string; suggestions: string[] } | null {
    if (!index) return null;
    stats.suggests++;
    const prefix = queryKey(query);
    return { prefix, suggestions: prefix ? index.lookup(prefix) : [] };
  }

  // --- collecting searches -------------------------------------------------------------------
  let pending = new Map<string, number>();
  // Who searched what since the last flush. One person repeating a term counts once per flush, so the
  // minimum count means "several people", not "one person, five times". Hashed with a salt that is
  // never stored; the set is emptied on every flush.
  let seen = new Set<string>();
  const salt = randomBytes(16);
  let flushing: Promise<number> | null = null;

  function record(query: string, client: string): boolean {
    const term = normalise(query);
    if (term.length < 2 || term.length > MAX_TERM || looksPrivate(term) || blocked(term)) {
      stats.searchesRejected++;
      return false;
    }
    const who = createHash('sha256').update(salt).update(client).digest('base64url').slice(0, 11) + term;
    if (seen.has(who)) return true;
    if (seen.size >= maxPending * 4 || (pending.size >= maxPending && !pending.has(term))) {
      stats.searchesDropped++; // a flood of distinct terms must not fill the memory
      return false;
    }
    seen.add(who);
    pending.set(term, (pending.get(term) ?? 0) + 1);
    stats.searchesAccepted++;
    return true;
  }

  async function write(): Promise<number> {
    const batch = pending;
    if (batch.size === 0) return 0;
    pending = new Map();
    seen = new Set();
    try {
      await db.addSearches(batch);
      stats.flushedTerms += batch.size;
      return batch.size;
    } catch (error) {
      // Put the counts back. If the database did apply them before the timeout, they are counted twice.
      // For popularity that is harmless; unlike clicks in project 5, nobody reads these counts as exact.
      stats.flushFailures++;
      for (const [term, n] of batch) {
        if (pending.size < maxPending || pending.has(term)) pending.set(term, (pending.get(term) ?? 0) + n);
      }
      throw error;
    }
  }
  /** One write at a time, otherwise two flushes could both take the same batch back after a failure. */
  const flush = () => (flushing ??= write().finally(() => (flushing = null)));

  return {
    rebuild,
    suggest,
    record,
    flush,
    ready: () => index !== null,
    pending: () => pending.size,
    stats: () => ({ ...stats, index: (index ?? EMPTY_INDEX).info }),
  };
}

export type Suggest = ReturnType<typeof createSuggest>;
