import { createClient } from 'redis';
import { cellKey, coverCells, normLon } from './geo.ts';

export interface Nearby {
  id: string;
  distanceM: number;
}

/** Latest known position per driver. Only the newest ping counts, nothing is kept as history. */
export interface Geo {
  /** false when the ping is older than (or as old as) the one already stored. */
  ping(id: string, lat: number, lon: number, ts: number): Promise<boolean>;
  /** Fresh drivers inside the radius, nearest first. */
  search(lat: number, lon: number, radiusM: number, limit: number): Promise<Nearby[]>;
  remove(id: string): Promise<void>;
  /** Drops drivers that stopped pinging. Returns how many. */
  sweep(): Promise<number>;
}

/** One offer per driver at a time: a claim with an expiry that only its owner can release. */
export interface Claims {
  claim(driverId: string, owner: string, ttlMs: number): Promise<boolean>;
  release(driverId: string, owner: string): Promise<void>;
  holder(driverId: string): Promise<string | null>;
}

// All scripts take the time from Redis itself, so replicas with different clocks agree on "fresh".
const NOW = `local t = redis.call('TIME'); local now = t[1] * 1000 + math.floor(t[2] / 1000)`;

// KEYS[1] = cell of the new position; ARGV = id, lon, lat, ts (client time, only used for ordering).
// "drv" holds "ts|cell" per driver, "seen" holds the server time of the last accepted ping.
const PING = `${NOW}
local old = redis.call('HGET', 'drv', ARGV[1])
local oldts, oldcell
if old then oldts, oldcell = string.match(old, '^(%d+)|(.*)$') end
if oldts and tonumber(oldts) >= tonumber(ARGV[4]) then return 0 end
if oldcell and oldcell ~= KEYS[1] then redis.call('ZREM', oldcell, ARGV[1]) end
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
redis.call('HSET', 'drv', ARGV[1], ARGV[4] .. '|' .. KEYS[1])
redis.call('ZADD', 'seen', now, ARGV[1])
return 1`;

// KEYS = cells to look at; ARGV = lon, lat, radius in m, count, stale ms.
// Replies a flat list: id, distance, id, distance ... The nearest of a cell can all be stale until the sweep
// removes them, so it looks further until it has enough fresh ones or the cell has no more.
const SEARCH = `${NOW}
local out = {}
local want = tonumber(ARGV[4])
for _, cell in ipairs(KEYS) do
  local count = want
  local fresh, found
  repeat
    fresh = {}
    found = redis.call('GEOSEARCH', cell, 'FROMLONLAT', ARGV[1], ARGV[2], 'BYRADIUS', ARGV[3], 'm', 'ASC', 'COUNT', count, 'WITHDIST')
    for _, hit in ipairs(found) do
      local seen = redis.call('ZSCORE', 'seen', hit[1])
      if seen and tonumber(seen) >= now - tonumber(ARGV[5]) then fresh[#fresh + 1] = hit end
    end
    local more = #found == count and #fresh < want
    count = count * 4
  until not more
  for _, hit in ipairs(fresh) do
    out[#out + 1] = hit[1]
    out[#out + 1] = hit[2]
  end
end
return out`;

// A geo set cannot expire single members, so this removes them by hand. Same code for sweep and for going offline.
const DROP = `
local function drop(id)
  local v = redis.call('HGET', 'drv', id)
  if v then
    local cell = string.match(v, '^%d+|(.*)$')
    if cell then redis.call('ZREM', cell, id) end
    redis.call('HDEL', 'drv', id)
  end
  redis.call('ZREM', 'seen', id)
end`;
const SWEEP = `${NOW}${DROP}
local ids = redis.call('ZRANGEBYSCORE', 'seen', '-inf', now - tonumber(ARGV[1]), 'LIMIT', 0, 1000)
for _, id in ipairs(ids) do drop(id) end
return #ids`;
const REMOVE = `${DROP}
drop(ARGV[1])
return 1`;

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Redis as live store. A slow or missing Redis turns into errors after timeoutMs, never a hang. */
export function connectRedis(url: string, opts: { cellDeg: number; staleMs: number; timeoutMs: number }) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    commandOptions: { timeout: opts.timeoutMs, rejectInFlight: true },
    socket: { connectTimeout: 1000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2000) },
  });
  client.on('error', () => {}); // callers see the failed command
  client.connect().catch(() => {});

  // EVALSHA saves sending the script text on every call. After a Redis restart the cache is empty:
  // NOSCRIPT, then one full EVAL loads it again.
  const shas = new Map<string, string>();
  async function run(script: string, keys: string[], args: (string | number)[]) {
    const options = { keys, arguments: args.map(String) };
    let sha = shas.get(script);
    if (sha) {
      try {
        return await client.evalSha(sha, options);
      } catch (error) {
        if (!(error as Error).message.includes('NOSCRIPT')) throw error;
      }
    }
    const result = await client.eval(script, options);
    sha = (await client.scriptLoad(script).catch(() => undefined)) ?? undefined;
    if (sha) shas.set(script, sha);
    return result;
  }

  const geo: Geo = {
    async ping(id, lat, lon, ts) {
      return (await run(PING, [cellKey(lat, lon, opts.cellDeg)], [id, normLon(lon), lat, ts])) === 1;
    },
    async search(lat, lon, radiusM, limit) {
      const cells = coverCells(lat, lon, radiusM, opts.cellDeg);
      const flat = (await run(SEARCH, cells, [normLon(lon), lat, radiusM, limit, opts.staleMs])) as string[];
      const found: Nearby[] = [];
      for (let i = 0; i < flat.length; i += 2) found.push({ id: flat[i], distanceM: Number(flat[i + 1]) });
      return found.sort((a, b) => a.distanceM - b.distanceM).slice(0, limit);
    },
    async remove(id) {
      await run(REMOVE, [], [id]);
    },
    async sweep() {
      return (await run(SWEEP, [], [opts.staleMs])) as number;
    },
  };

  const claims: Claims = {
    async claim(driverId, owner, ttlMs) {
      return (await client.set(`offer:${driverId}`, owner, { condition: 'NX', expiration: { type: 'PX', value: ttlMs } })) === 'OK';
    },
    async release(driverId, owner) {
      await run(RELEASE, [`offer:${driverId}`], [owner]);
    },
    holder: (driverId) => client.get(`offer:${driverId}`),
  };

  return { geo, claims, client };
}
