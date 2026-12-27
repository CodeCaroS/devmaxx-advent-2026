import { createClient, defineScript } from 'redis';

/** What can happen in a chat. id is the position in the stream, like "1735689600000-0", and only ever grows. */
export type Event = { id: string } & ({ user: string; text: string } | { removed: string } | { banned: string });

export const START = '0-0';
export function isAfter(a: string, b: string) {
  const [[aMs, aN], [bMs, bN]] = [a.split('-').map(Number), b.split('-').map(Number)];
  return aMs > bMs || (aMs === bMs && aN > bN);
}

// In one step: is the sender banned, did we have this message already, otherwise append it.
const SEND = `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 'banned' end
local known = redis.call('GET', KEYS[3])
if known then return known end
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', ARGV[3], '*', 'user', ARGV[1], 'text', ARGV[2])
redis.call('SET', KEYS[3], id, 'EX', 3600)
redis.call('EXPIRE', KEYS[1], 86400)
return id`;
const send = defineScript({
  SCRIPT: SEND,
  NUMBER_OF_KEYS: 3,
  parseCommand(parser, keys: string[], args: string[]) {
    parser.pushKeys(keys);
    parser.push(...args);
  },
  transformReply: undefined as unknown as () => string,
});

const stream = (room: string) => `{${room}}:chat`;
const banned = (room: string) => `{${room}}:banned`;
const toEvent = (m: { id: string; message: Record<string, string> }) => ({ id: m.id, ...m.message }) as Event;

/** The chat log in Redis: one stream per room. Every gateway reads all of it, so nothing depends on being connected in the right moment. */
export async function openLog(url: string, { keep = 20_000 } = {}) {
  const make = () => createClient({ url, scripts: { send }, disableOfflineQueue: true, socket: { connectTimeout: 1000, reconnectStrategy: (n) => Math.min(100 * 2 ** n, 1000) } }).on('error', (e) => console.error('Redis:', e.message));
  const client = make();
  const reader = make(); // waits for news most of the time, which would hold up everything else
  await Promise.all([client.connect(), reader.connect()]);
  return {
    /** Returns the position, or 'banned'. The same key again within an hour returns the first position. */
    send: (room: string, user: string, text: string, key: string) => client.send([stream(room), banned(room), `{${room}}:sent:${user}:${key}`], [user, text, String(keep)]) as unknown as Promise<string>,
    async remove(room: string, id: string) {
      await client.xAdd(stream(room), '*', { removed: id });
    },
    async ban(room: string, user: string) {
      await client.multi().sAdd(banned(room), user).xAdd(stream(room), '*', { banned: user }).exec();
    },
    /** The last n events, oldest first. */
    latest: async (room: string, n: number) => (await client.xRevRange(stream(room), '+', '-', { COUNT: n })).map(toEvent).reverse(),
    after: async (room: string, id: string, n: number) => (await client.xRange(stream(room), `(${id}`, '+', { COUNT: n })).map(toEvent),
    /** Is everything that came after this position still there? */
    async reaches(room: string, id: string) {
      if (!(await client.exists(stream(room)))) return true;
      const info = (await client.xInfoStream(stream(room))) as any;
      if (info['first-entry'] && !isAfter(info['first-entry'].id, id)) return true;
      // Nothing was cut off here. But a real position older than the first entry comes from a log that has expired since.
      return id === START && info['entries-added'] === info.length;
    },
    /** Waits up to ms for news in any of the rooms. */
    async news(positions: Map<string, string>, ms: number): Promise<Map<string, Event[]>> {
      const rooms = [...positions.keys()];
      const found = (await reader.xRead(rooms.map((room) => ({ key: stream(room), id: positions.get(room)! })), { BLOCK: ms, COUNT: 2000 })) as { name: string; messages: any[] }[] | null;
      return new Map((found ?? []).map((f) => [f.name.slice(1, f.name.lastIndexOf('}')), f.messages.map(toEvent)]));
    },
    ping: async () => void (await client.ping()),
    close() {
      client.destroy();
      reader.destroy();
    },
  };
}
export type Log = Awaited<ReturnType<typeof openLog>>;
