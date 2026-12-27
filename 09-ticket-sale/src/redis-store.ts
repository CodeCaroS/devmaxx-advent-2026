import { createClient, defineScript } from 'redis';
import type { PollInput, PollResult, QueueStore } from './waiting-room.ts';

// Waiting room in Redis: queue (score = place), active (score = admission end), seen (score = last poll in waiting time), pace (last admit time),
// pulse (last poll of anybody, and how much time does not count as waiting time).
// One script does join, admission and lookup, so a poll is one round trip and the admission logic cannot interleave.
const POLL = `
local now, rate, max, session, stale = tonumber(ARGV[2]), tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
-- In a running sale somebody polls all the time. A silence of more than 5 s means nobody could, because Redis or the
-- app was away. That time does not count, or everybody in the queue would be "gone" and the front would lose its place.
local beat = redis.call('HMGET', KEYS[5], 'last', 'skipped')
local before, skipped = tonumber(beat[1]) or now, tonumber(beat[2]) or 0
skipped = skipped + math.max(0, now - before - 5000)
redis.call('HSET', KEYS[5], 'last', math.max(before, now), 'skipped', skipped)
local waited = now - skipped
if ARGV[3] ~= '' then redis.call('ZADD', KEYS[1], 'NX', ARGV[3], ARGV[1]) end
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then redis.call('ZADD', KEYS[3], waited, ARGV[1]) end
if ARGV[4] == '1' then
  redis.call('SET', KEYS[4], now, 'NX')
  local last = tonumber(redis.call('GET', KEYS[4]))
  local n = math.floor((now - last) * rate / 1000)
  if n >= 1 then
    local want = math.min(n, max - redis.call('ZCARD', KEYS[2]))
    local taken, tries = 0, 0
    while taken < want and tries < want * 5 + 20 do
      tries = tries + 1
      local popped = redis.call('ZPOPMIN', KEYS[1], 1)
      if #popped == 0 then break end
      local seen = redis.call('ZSCORE', KEYS[3], popped[1])
      redis.call('ZREM', KEYS[3], popped[1])
      -- Someone who closed the tab must not take a slot from someone who is still there.
      if seen and tonumber(seen) >= waited - stale then
        redis.call('ZADD', KEYS[2], now + session, popped[1])
        taken = taken + 1
      end
    end
    -- Keep the fraction of a slot, unless the pace was held back by a full room or an empty queue.
    if taken == n then last = last + n * 1000 / rate else last = now end
    redis.call('SET', KEYS[4], string.format('%.3f', last))
  end
end
local active = redis.call('ZSCORE', KEYS[2], ARGV[1])
local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
return { active and tonumber(active) or -1, rank or -1, redis.call('ZCARD', KEYS[1]) }
`;

/** A slow or missing Redis turns into errors after timeoutMs, never a hang. */
export function connectRedisStore(url: string, prefix = 'sale:', timeoutMs = 500) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    commandOptions: { timeout: timeoutMs, rejectInFlight: true },
    socket: { connectTimeout: 1000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2000) },
    scripts: {
      saleLobby: defineScript({
        NUMBER_OF_KEYS: 5,
        SCRIPT: POLL,
        // The prefix travels as an argument: node-redis shares script definitions between clients, so a closure over it would leak across clients.
        parseCommand(parser, prefix: string, input: PollInput) {
          for (const name of ['queue', 'active', 'seen', 'pace', 'pulse']) parser.pushKey(prefix + name);
          parser.push(input.visitor, String(input.now), input.joinScore ?? '', input.admit ? '1' : '0');
          parser.push(String(input.ratePerSec), String(input.maxActive), String(input.sessionMs), String(input.staleMs));
        },
      }),
    },
  });
  let down = false;
  const track = async <R>(command: () => Promise<R>) => {
    try {
      const result = await command();
      if (down) console.log('Redis available again');
      down = false;
      return result;
    } catch (error) {
      if (!down) console.error('Redis unavailable, no new admissions:', (error as Error).message);
      down = true;
      throw error;
    }
  };
  client.on('error', () => {}); // reported once through track()
  client.connect().catch(() => {});

  const store: QueueStore = {
    async poll(input): Promise<PollResult> {
      const [active, rank, queued] = (await track(() => (client as any).saleLobby(prefix, input))) as number[];
      return { activeUntil: active < 0 ? null : active, rank: rank < 0 ? null : rank, queued };
    },
    async release(visitor) {
      await track(() => client.multi().zRem(`${prefix}active`, visitor).zRem(`${prefix}queue`, visitor).zRem(`${prefix}seen`, visitor).exec());
    },
  };
  return { store, client };
}
