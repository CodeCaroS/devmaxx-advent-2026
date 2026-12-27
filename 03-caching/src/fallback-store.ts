import type { Store } from './cache.ts';

type Options = {
  maxEntries: number; // local memory is small, so it keeps only the most used products
  ttlMs: number; // short, because other app instances cannot clear these entries
  retryAfterMs: number; // how long to skip the shared store after it failed
  now?: () => number;
};

/**
 * Uses the shared store while it works. When it fails, answers from a small local LRU, so a
 * cache outage does not send every request to the database, and only one request per
 * retryAfterMs pays the shared store's timeout.
 */
export function withLocalFallback(shared: Store, { maxEntries, ttlMs, retryAfterMs, now = () => performance.now() }: Options) {
  const local = new Map<string, { value: string; expiresAt: number }>();
  const missedDeletes = new Set<string>(); // invalidations Redis did not get
  const writing = new Set<{ key: string; outdated: boolean }>(); // running set calls
  const stats = { localHits: 0, sharedFailures: 0 };
  let skipUntil = -Infinity;

  const localGet = (key: string) => {
    const entry = local.get(key);
    if (!entry || entry.expiresAt <= now()) {
      local.delete(key);
      return null;
    }
    local.delete(key); // re-insert: Map order is the LRU order
    local.set(key, entry);
    stats.localHits++;
    return entry.value;
  };
  const localSet = (key: string, value: string, ttl: number) => {
    local.delete(key);
    local.set(key, { value, expiresAt: now() + Math.min(ttl, ttlMs) });
    if (local.size > maxEntries) local.delete(local.keys().next().value!);
  };

  /** Runs on the shared store, or returns undefined when it is (still) failing. */
  async function tryShared<R>(command: () => Promise<R>): Promise<{ result: R } | undefined> {
    if (now() < skipUntil) return undefined;
    try {
      // Back after an outage: first remove what was changed meanwhile, or Redis serves old prices.
      for (const key of missedDeletes) {
        await shared.del(key);
        missedDeletes.delete(key);
      }
      const result = await command();
      local.clear(); // the shared store is the truth again
      return { result };
    } catch {
      stats.sharedFailures++;
      skipUntil = now() + retryAfterMs;
      return undefined;
    }
  }

  const store: Store = {
    async get(key) {
      const reply = await tryShared(() => shared.get(key));
      return reply ? reply.result : localGet(key);
    },
    async set(key, value, ttl) {
      const write = { key, outdated: false };
      writing.add(write);
      try {
        // While the shared store hangs, the price may change. Then this value is old and must not be kept here.
        if (!(await tryShared(() => shared.set(key, value, ttl))) && !write.outdated) localSet(key, value, ttl);
      } finally {
        writing.delete(write);
      }
    },
    async del(key) {
      local.delete(key);
      for (const write of writing) if (write.key === key) write.outdated = true;
      if (!(await tryShared(() => shared.del(key)))) missedDeletes.add(key);
    },
  };
  return { store, stats };
}
