import { createClient } from 'redis';
import type { Point } from './points.ts';

const STREAM = 'points';
const GROUP = 'writers';

export interface Batch {
  ids: string[];
  points: Point[];
}
/** The durable buffer between agents and database. An accepted report stays here until it is in Postgres. */
export interface Buffer {
  add(points: Point[]): Promise<void>;
  backlog(): Promise<number>;
  /** Reports another writer took and never finished come first, then new ones. */
  take(consumer: string, max: number, blockMs: number, abandonedMs: number): Promise<Batch>;
  done(ids: string[]): Promise<void>;
}

export async function connectBuffer(url: string, prefix = ''): Promise<Buffer & { close(): void }> {
  const client = createClient({ url, socket: { connectTimeout: 1000 }, disableOfflineQueue: true });
  client.on('error', (error) => console.error('Redis:', error.message));
  await client.connect();
  const key = prefix + STREAM;
  await client.xGroupCreate(key, GROUP, '0', { MKSTREAM: true }).catch((error: Error) => {
    if (!error.message.includes('BUSYGROUP')) throw error;
  });
  const toBatch = (messages: { id: string; message: Record<string, string> }[]): Batch => ({
    ids: messages.map((m) => m.id),
    points: messages.flatMap((m) => JSON.parse(m.message.p) as Point[]),
  });
  return {
    add: async (points) => void (await client.xAdd(key, '*', { p: JSON.stringify(points) })),
    backlog: () => client.xLen(key),
    async take(consumer, max, blockMs, abandonedMs) {
      const claimed = await client.xAutoClaim(key, GROUP, consumer, abandonedMs, '0-0', { COUNT: max });
      const old = claimed.messages.filter((m) => m !== null);
      if (old.length) return toBatch(old);
      const fresh = (await client.xReadGroup(GROUP, consumer, { key, id: '>' }, { COUNT: max, BLOCK: blockMs })) as any;
      return toBatch(fresh?.[0]?.messages ?? []);
    },
    // Deleting too keeps the stream length equal to the work that is left.
    done: async (ids) => void (await client.multi().xAck(key, GROUP, ids).xDel(key, ids).exec()),
    close: () => client.destroy(),
  };
}
