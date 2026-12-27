import { CacheError, createFeed, type Cache, type Database, type Post } from '../src/feed.ts';

/** In-memory stand-ins with the same rules as Postgres and Redis, so the feed logic runs without either. */
export function fakes(threshold = 1000) {
  const posts: (Post & { deleted: boolean })[] = [];
  const follows = new Set<string>();
  const accounts = new Map<number, { count: number; celebrity: boolean }>();
  const jobs = new Map<number, { author: number; push: boolean; next: number; locked: boolean }>();
  const owed = new Map<string, [number, number]>();
  const calls = { hydrate: 0, feedFromDb: 0, timelineIds: 0 };
  const isFollowing = (f: number, a: number) => follows.has(`${f}:${a}`);
  const followersOf = (a: number) => [...follows].map((k) => k.split(':').map(Number)).filter(([, x]) => x === a).map(([f]) => f).sort((x, y) => x - y);
  const followeesOf = (f: number) => [...follows].map((k) => k.split(':').map(Number)).filter(([x]) => x === f).map(([, a]) => a);
  const newestFirst = (list: Post[]) => [...list].sort((a, b) => b.id - a.id);

  const db: Database = {
    createPost: async (author, body) => {
      const post = { id: posts.length + 1, author, body, createdAt: new Date(posts.length * 1000).toISOString(), deleted: false };
      posts.push(post);
      jobs.set(post.id, { author, push: !accounts.get(author)?.celebrity, next: 0, locked: false });
      return post;
    },
    deletePost: async (user, id) => {
      const p = posts.find((x) => x.id === id && !x.deleted);
      if (!p) return 'missing';
      if (p.author !== user) return 'forbidden';
      p.deleted = true;
      return 'deleted';
    },
    follow: async (f, a) => {
      if (isFollowing(f, a)) return null;
      follows.add(`${f}:${a}`);
      const acc = accounts.get(a) ?? { count: 0, celebrity: false };
      acc.count++;
      acc.celebrity ||= acc.count >= threshold;
      accounts.set(a, acc);
      return { celebrity: acc.celebrity };
    },
    unfollow: async (f, a) => {
      if (!follows.delete(`${f}:${a}`)) return false;
      accounts.get(a)!.count--;
      return true;
    },
    celebrityFollowees: async (u) => followeesOf(u).filter((a) => accounts.get(a)?.celebrity),
    timelineIds: async (u, n) => {
      calls.timelineIds++;
      const authors = new Set([u, ...followeesOf(u).filter((a) => !accounts.get(a)?.celebrity)]);
      return newestFirst(posts.filter((p) => !p.deleted && authors.has(p.author))).slice(0, n).map((p) => p.id);
    },
    authorIds: async (a, n) => newestFirst(posts.filter((p) => !p.deleted && p.author === a)).slice(0, n).map((p) => p.id),
    hydrate: async (u, ids) => {
      calls.hydrate++;
      return newestFirst(posts.filter((p) => ids.includes(p.id) && !p.deleted && (p.author === u || isFollowing(u, p.author))));
    },
    feedFromDb: async (u, before, n) => {
      calls.feedFromDb++;
      return newestFirst(posts.filter((p) => !p.deleted && (before === null || p.id < before) && (p.author === u || isFollowing(u, p.author)))).slice(0, n);
    },
    oweBackfill: async (f, a) => void owed.set(`${f}:${a}`, [f, a]),
    runBackfill: async (work) => {
      const [key, pair] = [...owed][0] ?? [];
      if (!key || !pair) return false;
      await work(...pair);
      return owed.delete(key);
    },
    runFanoutBatch: async (size, work) => {
      const [id, job] = [...jobs].sort(([a], [b]) => a - b).find(([, j]) => !j.locked) ?? [];
      if (!job || id === undefined) return false;
      job.locked = true; // what FOR UPDATE SKIP LOCKED does
      try {
        if (posts[id - 1].deleted) return jobs.delete(id), true;
        const followers = job.push ? followersOf(job.author).filter((f) => f > job.next).slice(0, size) : [];
        await work({ postId: id, author: job.author, followers });
        if (followers.length < size) jobs.delete(id);
        else job.next = followers[followers.length - 1];
      } finally {
        job.locked = false;
      }
      return true;
    },
  };

  const sets = new Map<string, { ids: Set<number>; built: boolean }>();
  const control = { down: false, failWrites: 0, writes: 0 };
  const cache: Cache = {
    read: async (keys, before, n) => {
      if (control.down) throw new CacheError('down');
      return keys.map((k) => {
        const s = sets.get(k);
        const ids = [...(s?.ids ?? [])].filter((id) => before === null || id < before).sort((a, b) => b - a).slice(0, n);
        return { ids, built: s?.built ?? false };
      });
    },
    write: async (keys, ids, cap, built) => {
      if (control.down) throw new CacheError('down');
      if (control.failWrites > 0 && --control.failWrites === 0) throw new CacheError('write failed');
      control.writes++;
      for (const k of keys) {
        const s = sets.get(k) ?? { ids: new Set<number>(), built: false };
        ids.forEach((id) => s.ids.add(id));
        s.built ||= built;
        s.ids = new Set([...s.ids].sort((a, b) => b - a).slice(0, cap));
        sets.set(k, s);
      }
    },
    remove: async (keys, id) => {
      if (control.down) throw new CacheError('down');
      for (const k of keys) sets.get(k)?.ids.delete(id);
    },
  };

  const make = (options: { timelineCap?: number; batchSize?: number } = {}) => createFeed({ db, cache, ...options });
  const drain = async (feed: ReturnType<typeof make>) => {
    while (await feed.work());
  };
  return { db, cache, sets, control, calls, jobs, make, drain, posts };
}
