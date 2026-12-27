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

/** The right to rebuild or update one season. */
export interface Lock {
  token: string;
  /** Keeps it a while longer. false: it is gone, because Redis was emptied or this took too long. */
  extend(): Promise<boolean>;
  release(): Promise<unknown>;
}

/** The sorted copy in Redis. It may vanish at any time; "synced" says up to which moment it contains everything. */
export function connectBoard(url: string, prefix = '', timeoutMs = 1000) {
  const client = createClient({ url, disableOfflineQueue: true, commandOptions: { timeout: timeoutMs, rejectInFlight: true }, socket: { connectTimeout: 1000 } });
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

  // The lock lives in the same Redis as the board. If Redis is emptied, the lock is gone too, so "still mine" also means
  // "everything I wrote is still there". Without this check the marker could end up on a board that is nearly empty.
  const IF_MINE = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end `;
  const ifMine = async (season: number, token: string, action: string, ...args: (string | number)[]) =>
    (await client.eval(`${IF_MINE}${action} return 1`, { keys: [`${key(season)}:lock`, key(season), `${key(season)}:synced`], arguments: [token, ...args.map(String)] })) === 1;

  return {
    ready,
    ping: () => client.ping(),
    close: () => client.destroy(),
    /** GT: an older, lower value arriving late changes nothing. So the order of updates does not matter. */
    async put(season: number, entries: Entry[]) {
      if (entries.length) await client.zAdd(key(season), entries.map((e) => ({ value: e.player, score: pack(e.score, e.seconds) })), { condition: 'GT' });
    },
    synced: (season: number) => client.get(`${key(season)}:synced`),
    /** false if the lock is gone: then the board may be incomplete and gets no marker. */
    setSynced: (season: number, token: string, until: string, ttlSeconds: number) =>
      // The marker goes first: a board without marker is rebuilt, a marker without board would lie.
      ifMine(season, token, `redis.call('SET', KEYS[3], ARGV[2], 'EX', ARGV[3]) redis.call('EXPIRE', KEYS[2], ARGV[3] + 60)`, until, ttlSeconds),
    /** A rebuild that failed leaves nothing behind. */
    discard: (season: number, token: string) => ifMine(season, token, `redis.call('DEL', KEYS[2], KEYS[3])`),
    /** Memory is full: the running season is worth more than old ones somebody looked up. */
    async dropOthers(season: number) {
      for await (const keys of client.scanIterator({ MATCH: `${prefix}board:{*`, COUNT: 1000 })) {
        const others = keys.filter((k) => !k.startsWith(key(season)));
        if (others.length) await client.unlink(others);
      }
    },
    async lock(season: number, ms: number): Promise<Lock | null> {
      const token = randomUUID();
      if (!(await client.set(`${key(season)}:lock`, token, { condition: 'NX', expiration: { type: 'PX', value: ms } }))) return null;
      return {
        token,
        extend: () => ifMine(season, token, `redis.call('PEXPIRE', KEYS[1], ARGV[2])`, ms),
        release: () => ifMine(season, token, `redis.call('DEL', KEYS[1])`),
      };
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
