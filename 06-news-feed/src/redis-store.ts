import { createClient } from 'redis';
import { CacheError, type Cache } from './feed.ts';

/**
 * Timelines as sorted sets: member and score are both the post id, so ids sort like time and
 * a re-sent id changes nothing. The member "0" with score 0 marks a key as completely built.
 * A key that only received pushed posts has no marker and is rebuilt from Postgres on first read.
 */
export function connectRedisCache(url: string, timeoutMs = 200, ttlSeconds = 7 * 24 * 3600) {
  const client = createClient({
    url,
    disableOfflineQueue: true, // down means an error right away, not a queue of waiting requests
    commandOptions: { timeout: timeoutMs, rejectInFlight: true },
    socket: { connectTimeout: 1000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2000) },
  });
  let down = false;
  const track = async <R>(command: () => Promise<R>) => {
    try {
      const result = await command();
      if (down) console.log('Redis available again');
      down = false;
      return result;
    } catch (error) {
      if (!down) console.error('Redis unavailable, reading Postgres directly:', (error as Error).message);
      down = true;
      throw new CacheError((error as Error).message);
    }
  };
  client.on('error', () => {}); // reported once through track()
  client.connect().catch(() => {});

  const cache: Cache = {
    read: (keys, before, n) =>
      track(async () => {
        const multi = client.multi();
        for (const key of keys) {
          multi.addCommand(['ZSCORE', key, '0']);
          // ZRANGE ... REV takes the upper bound first. "(0" leaves the marker out.
          multi.addCommand(['ZRANGE', key, before === null ? '+inf' : `(${before}`, '(0', 'BYSCORE', 'REV', 'LIMIT', '0', String(n)]);
        }
        const replies = (await multi.exec()) as unknown[];
        return keys.map((_, i) => ({
          built: replies[2 * i] !== null,
          ids: (replies[2 * i + 1] as string[]).map(Number),
        }));
      }),

    write: (keys, ids, cap, built) =>
      track(async () => {
        if (ids.length === 0 && !built) return;
        const multi = client.multi();
        const members = ids.flatMap((id) => [String(id), String(id)]);
        if (built) members.push('0', '0');
        for (const key of keys) {
          if (members.length > 0) multi.addCommand(['ZADD', key, ...members]);
          // Rank 0 is kept: it is the marker on a built key. A key can therefore hold cap + 1 entries.
          multi.addCommand(['ZREMRANGEBYRANK', key, '1', String(-(cap + 1))]);
          multi.addCommand(['EXPIRE', key, String(ttlSeconds)]);
        }
        await multi.exec();
      }),

    remove: (keys, id) =>
      track(async () => {
        const multi = client.multi();
        for (const key of keys) multi.addCommand(['ZREM', key, String(id)]);
        await multi.exec();
      }),
  };
  return { cache, client };
}
