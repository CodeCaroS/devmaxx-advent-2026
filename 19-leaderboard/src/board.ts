import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { pack, scoreOf } from './order.ts';
import type { Entry } from './store.ts';

export interface Row {
  rank: number;
  player: string;
  score: number;
}
export interface Around {
  total: number;
  me: Row;
  neighbours: Row[];
}

/** The sorted copy in Redis. It may vanish at any time; "synced" says up to which moment it contains everything. */
export function connectBoard(url: string, prefix = '') {
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1000 } });
  client.on('error', (error) => console.error('Redis:', error.message));
  const ready = client.connect().catch(() => {});
  const key = (season: number) => `${prefix}board:{${season}}`;
  const rows = (list: { value: string; score: number }[], first: number): Row[] => list.map((e, i) => ({ rank: first + i, player: e.value, score: scoreOf(e.score) }));

  // Rank and neighbours from one moment. In two calls the player could move in between.
  const AROUND = `
    local rank = redis.call('ZREVRANK', KEYS[1], ARGV[1])
    if not rank then return false end
    local from = math.max(0, rank - ARGV[2])
    return {rank, from, redis.call('ZCARD', KEYS[1]), redis.call('ZRANGE', KEYS[1], from, rank + ARGV[2], 'REV', 'WITHSCORES')}`;

  return {
    ready,
    ping: () => client.ping(),
    close: () => client.destroy(),
    /** GT: an older, lower value arriving late changes nothing. So the order of updates does not matter. */
    async put(season: number, entries: Entry[]) {
      if (entries.length) await client.zAdd(key(season), entries.map((e) => ({ value: e.player, score: pack(e.score, e.seconds) })), { condition: 'GT' });
    },
    synced: (season: number) => client.get(`${key(season)}:synced`),
    async setSynced(season: number, until: string, ttlSeconds: number) {
      // The marker goes first: a board without marker is rebuilt, a marker without board would lie.
      await client.multi().set(`${key(season)}:synced`, until, { EX: ttlSeconds }).expire(key(season), ttlSeconds + 60).exec();
    },
    async lock(season: number, ms: number) {
      const name = `${key(season)}:lock`;
      const token = randomUUID();
      if (!(await client.set(name, token, { condition: 'NX', expiration: { type: 'PX', value: ms } }))) return null;
      return () => client.eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end return 0`, { keys: [name], arguments: [token] });
    },
    top: async (season: number, limit: number, offset = 0): Promise<{ total: number; rows: Row[] }> => {
      const [total, list] = await Promise.all([client.zCard(key(season)), client.zRangeWithScores(key(season), offset, offset + limit - 1, { REV: true })]);
      return { total, rows: rows(list, offset + 1) };
    },
    async around(season: number, player: string, each: number): Promise<Around | null> {
      const answer = (await client.eval(AROUND, { keys: [key(season)], arguments: [player, String(each)] })) as [number, number, number, string[]] | null;
      if (!answer) return null;
      const [rank, from, total, flat] = answer;
      const list = rows(Array.from({ length: flat.length / 2 }, (_, i) => ({ value: flat[i * 2], score: Number(flat[i * 2 + 1]) })), from + 1);
      return { total, me: list[rank - from], neighbours: list };
    },
  };
}
export type Board = ReturnType<typeof connectBoard>;
