import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Small rows you query: one per paste. */
export type Row = { id: string; size: number; expiresAt: Date; deleteTokenHash: string };
export type Rows = {
  /** Reserves the id; false if it is taken. */
  insert(row: Row): Promise<boolean>;
  find(id: string): Promise<Row | null>;
  remove(id: string): Promise<void>;
  expired(now: Date, limit: number): Promise<string[]>;
};
/** The bytes, fetched by key. */
export type Blobs = {
  put(key: string, body: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
};

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// 62^12 ≈ 3·10^21: even with a billion pastes, a guess hits one only about once in 3·10^12 tries.
export const randomId = () => Array.from({ length: 12 }, () => ALPHABET[randomInt(62)]).join('');
export const isId = (value: string) => /^[0-9A-Za-z]{12}$/.test(value);
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

type Options = {
  rows: Rows;
  blobs: Blobs;
  lifetimeMs: number;
  hotBytes: number; // memory for pastes that are read a lot
  now?: () => Date;
  newId?: () => string;
  /** Removes a URL from the CDN, so a deleted paste stops being served at once. */
  purge?: (id: string) => Promise<void>;
  purgePauseMs?: number;
};

export function createPastes({ rows, blobs, lifetimeMs, hotBytes, now = () => new Date(), newId = randomId, purge = async () => {}, purgePauseMs = 200 }: Options) {
  const hot = new Map<string, { row: Row; text: Buffer }>(); // LRU in Map order
  let hotSize = 0;
  const inflight = new Map<string, Promise<{ row: Row; text: Buffer } | null>>();
  const stats = { created: 0, reads: 0, hotHits: 0, storageReads: 0, deleted: 0, purgeFailures: 0 };
  const deleted = new Set<string>(); // a read that overlaps a delete must not bring the paste back
  const forget = (id: string) => {
    const cached = hot.get(id);
    if (cached) {
      hot.delete(id);
      hotSize -= cached.text.length;
    }
  };

  const remember = (id: string, entry: { row: Row; text: Buffer }) => {
    if (entry.text.length > hotBytes / 10) return; // one big paste must not push out all others
    hot.set(id, entry);
    hotSize += entry.text.length;
    for (const [oldId, old] of hot) {
      if (hotSize <= hotBytes) break;
      hot.delete(oldId);
      hotSize -= old.text.length;
    }
  };

  async function load(id: string) {
    const row = await rows.find(id);
    if (!row || row.expiresAt <= now()) return null;
    stats.storageReads++;
    const text = await blobs.get(id);
    if (!text || deleted.has(id)) return null; // upload not finished, or deleted meanwhile
    const entry = { row, text };
    remember(id, entry);
    return entry;
  }

  async function purgeCopy(id: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await purge(id);
      } catch (error) {
        if (attempt === 3) {
          stats.purgeFailures++;
          throw new Error(`CDN purge of ${id} failed: ${(error as Error).message}`);
        }
        await new Promise((resolve) => setTimeout(resolve, purgePauseMs * attempt)); // it may just be restarting
      }
    }
  }

  return {
    stats,
    /** Reserves an id in the database first, so an upload can never overwrite another paste. */
    async create(text: Buffer) {
      const expiresAt = new Date(now().getTime() + lifetimeMs);
      // Only the creator gets this; the database keeps its hash.
      const deleteToken = randomBytes(24).toString('base64url');
      for (let attempt = 0; attempt < 5; attempt++) {
        const id = newId();
        if (!(await rows.insert({ id, size: text.length, expiresAt, deleteTokenHash: hash(deleteToken) }))) continue;
        try {
          await blobs.put(id, text);
        } catch (error) {
          // A timed-out upload may still have landed; nothing else would ever remove those bytes.
          await blobs.remove(id).catch(() => {});
          await rows.remove(id).catch(() => {});
          throw error;
        }
        stats.created++;
        return { id, expiresAt, deleteToken };
      }
      throw new Error('No free id found');
    },

    async read(id: string): Promise<{ row: Row; text: Buffer; hot: boolean } | null> {
      stats.reads++;
      const cached = hot.get(id);
      if (cached && cached.row.expiresAt > now()) {
        hot.delete(id); // move to the newest end
        hot.set(id, cached);
        stats.hotHits++;
        return { ...cached, hot: true };
      }
      if (cached) forget(id);
      // A viral link that is not in memory yet costs one storage read, not thousands.
      let pending = inflight.get(id);
      if (!pending) {
        pending = load(id).finally(() => inflight.delete(id));
        inflight.set(id, pending);
      }
      const entry = await pending;
      return entry && { ...entry, hot: false };
    },

    /** Deletes all expired pastes, a batch at a time: bytes first, then the row, so no row points at nothing for long. */
    async removeExpired(batch = 500) {
      for (let count = 0; ; ) {
        const ids = await rows.expired(now(), batch);
        for (const id of ids) {
          await blobs.remove(id);
          await rows.remove(id);
          forget(id);
        }
        count += ids.length;
        if (ids.length < batch) return count;
      }
    },

    /**
     * Owner delete: app memory, storage, the CDN copy, and the row last. Browsers drop theirs within a minute.
     * If a step fails, this throws and the row is still there, so the owner can simply try again. Without
     * the bytes nobody can read the paste in the meantime.
     */
    async delete(id: string, token: string): Promise<'deleted' | 'forbidden' | 'missing'> {
      const row = await rows.find(id);
      if (!row) return 'missing';
      const given = Buffer.from(hash(token));
      if (!timingSafeEqual(given, Buffer.from(row.deleteTokenHash))) return 'forbidden';
      deleted.add(id);
      forget(id); // first, so app memory stops serving it even if the storage delete fails
      const running = inflight.get(id);
      inflight.delete(id);
      await blobs.remove(id); // if this fails the mark stays: this process no longer serves the paste either way
      try {
        await purgeCopy(id);
        await rows.remove(id);
      } finally {
        // Without the bytes no new read finds the paste; only a read already running still needs the mark.
        const unmark = () => deleted.delete(id); // else the set grows with every delete
        if (running) running.then(unmark, unmark);
        else unmark();
      }
      stats.deleted++;
      return 'deleted';
    },
  };
}

export type Pastes = ReturnType<typeof createPastes>;
