/** The cache failed or was too slow. Reads then fall back to Postgres. */
export class CacheError extends Error {}

export type Post = { id: number; author: number; body: string; createdAt: string };

/** Work for one batch of one fan-out job. `followers` is empty for a post that is not pushed. */
export type FanoutBatch = { postId: number; author: number; followers: number[] };

export type Database = {
  /** Stores the post and its fan-out job in one statement, so both exist or neither does. */
  createPost(author: number, body: string): Promise<Post>;
  deletePost(user: number, id: number): Promise<'deleted' | 'missing' | 'forbidden'>;
  /** Null if the follow already existed, otherwise whether the followee is a celebrity now. */
  follow(follower: number, followee: number): Promise<{ celebrity: boolean } | null>;
  unfollow(follower: number, followee: number): Promise<boolean>;
  celebrityFollowees(user: number): Promise<number[]>;
  /** Newest ids for a rebuilt timeline: own posts and posts of followees that are not celebrities. */
  timelineIds(user: number, n: number): Promise<number[]>;
  authorIds(author: number, n: number): Promise<number[]>;
  /** Bodies in one query. Drops deleted posts and posts of accounts the user does not follow. Newest first. */
  hydrate(user: number, ids: number[]): Promise<Post[]>;
  /** The slow way, straight from Postgres: a join over everything the user follows. */
  feedFromDb(user: number, before: number | null, n: number): Promise<Post[]>;
  /** Claims one job with FOR UPDATE SKIP LOCKED, runs `work` for one follower batch, advances the job. False if idle. */
  runFanoutBatch(size: number, work: (batch: FanoutBatch) => Promise<void>): Promise<boolean>;
  /** Remembers that a new follower did not get the first posts because the cache failed. */
  oweBackfill(follower: number, followee: number): Promise<void>;
  /** Makes up for one of them. False if none is due. */
  runBackfill(work: (follower: number, followee: number) => Promise<void>): Promise<boolean>;
};

export type Cache = {
  /** One sorted set per key, newest first, ids below `before`. `built` is false if the key is missing or incomplete. */
  read(keys: string[], before: number | null, n: number): Promise<{ ids: number[]; built: boolean }[]>;
  /** Adds ids to every key and trims each to `cap`. `built` marks the key as complete. Safe to repeat. */
  write(keys: string[], ids: number[], cap: number, built: boolean): Promise<void>;
  remove(keys: string[], id: number): Promise<void>;
};

type Options = { db: Database; cache: Cache; timelineCap?: number; authorCap?: number; batchSize?: number };

export const timelineKey = (user: number) => `tl:${user}`;
export const authorKey = (author: number) => `au:${author}`;

/**
 * Hybrid fan-out feed. Posts of normal accounts are pushed into follower timelines by a worker.
 * Celebrity posts live once in the author's own list and are merged in when a feed is read.
 */
export function createFeed({ db, cache, timelineCap = 800, authorCap = 100, batchSize = 500 }: Options) {
  const stats = { fromCache: 0, fromDb: 0, fallbacks: 0, rebuilds: 0, fanoutBatches: 0, pushedTimelines: 0, cacheErrors: 0 };

  /** Newest `n` distinct ids from the user's timeline and the lists of followed celebrities, below `before`. */
  async function candidates(user: number, keys: string[], before: number | null, n: number) {
    let lists = await cache.read(keys, before, n);
    const stale = keys.filter((_, i) => !lists[i].built);
    if (stale.length > 0) {
      // A missing key (evicted, expired, new user) is rebuilt from Postgres. Slow once, then fast again.
      stats.rebuilds += stale.length;
      for (const key of stale) {
        const ids = key === timelineKey(user) ? await db.timelineIds(user, timelineCap) : await db.authorIds(Number(key.slice(3)), authorCap);
        await cache.write([key], ids, key === timelineKey(user) ? timelineCap : authorCap, true);
      }
      lists = await cache.read(keys, before, n); // also sees what the workers added meanwhile
    }
    return [...new Set(lists.flatMap((l) => l.ids))].sort((a, b) => b - a).slice(0, n);
  }

  async function fromCache(user: number, before: number | null, limit: number) {
    const keys = [timelineKey(user), ...(await db.celebrityFollowees(user)).map(authorKey)];
    const items: Post[] = [];
    let cursor = before;
    let exhausted = false;
    // Deleted posts and unfollowed accounts are dropped when the bodies are loaded, so a round can
    // return fewer posts than ids. Read further until the page is full (a few rounds at most).
    for (let round = 0; round < 4 && items.length < limit && !exhausted; round++) {
      const ids = await candidates(user, keys, cursor, limit * 2);
      if (ids.length < limit * 2) exhausted = true;
      if (ids.length === 0) break;
      items.push(...(await db.hydrate(user, ids)));
      cursor = ids[ids.length - 1];
    }
    if (items.length > limit) {
      items.length = limit;
      return { items, nextCursor: items[limit - 1].id };
    }
    return { items, nextCursor: exhausted ? null : cursor };
  }

  async function fromDb(user: number, before: number | null, limit: number) {
    stats.fromDb++;
    const rows = await db.feedFromDb(user, before, limit + 1);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items[limit - 1].id : null };
  }

  async function bestEffort(action: Promise<void>) {
    await action.catch(() => stats.cacheErrors++);
  }

  /** Gives a new follower a few posts to start with. */
  async function backfill(follower: number, followee: number) {
    await cache.write([timelineKey(follower)], await db.authorIds(followee, 20), timelineCap, false);
  }

  return {
    stats,

    async post(user: number, body: string) {
      const post = await db.createPost(user, body);
      // The author sees the post at once. If this fails the worker does the same write later.
      await bestEffort(cache.write([timelineKey(user)], [post.id], timelineCap, false));
      await bestEffort(cache.write([authorKey(user)], [post.id], authorCap, false));
      return post;
    },

    async remove(user: number, id: number) {
      const result = await db.deletePost(user, id);
      // Other timelines keep the id; it is filtered out when the bodies are loaded.
      if (result === 'deleted') await bestEffort(cache.remove([timelineKey(user), authorKey(user)], id));
      return result;
    },

    async follow(follower: number, followee: number) {
      const result = await db.follow(follower, followee);
      if (result && !result.celebrity) {
        // A celebrity needs nothing: it is merged on read.
        await backfill(follower, followee).catch(async () => {
          stats.cacheErrors++;
          await db.oweBackfill(follower, followee); // a worker does it later, or a complete timeline would miss these posts for good
        });
      }
      return result !== null;
    },

    unfollow: (follower: number, followee: number) => db.unfollow(follower, followee),

    /** `before` is a post id: only older posts come back. Ids never change, so pages do not shift. */
    async read(user: number, before: number | null, limit: number, source: 'cache' | 'db' = 'cache') {
      if (source === 'cache') {
        try {
          const page = await fromCache(user, before, limit);
          stats.fromCache++;
          return page;
        } catch (error) {
          // Redis down or slow: Postgres still has everything, only slower.
          if (!(error instanceof CacheError)) throw error;
          stats.fallbacks++;
        }
      }
      return fromDb(user, before, limit);
    },

    /** One follower batch of one job, or one owed backfill. False if nothing is waiting. */
    async work(): Promise<boolean> {
      const worked = await db.runFanoutBatch(batchSize, async ({ postId, author, followers }) => {
        stats.fanoutBatches++;
        // Repeated on every batch on purpose: cheap, and it covers a crash right after the post was stored.
        await cache.write([authorKey(author)], [postId], authorCap, false);
        await cache.write([timelineKey(author)], [postId], timelineCap, false);
        if (followers.length > 0) {
          await cache.write(followers.map(timelineKey), [postId], timelineCap, false);
          stats.pushedTimelines += followers.length;
        }
      });
      return worked || db.runBackfill(backfill);
    },
  };
}

export type Feed = ReturnType<typeof createFeed>;
