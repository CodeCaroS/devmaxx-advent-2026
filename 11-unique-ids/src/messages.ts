import { decode } from './snowflake.ts';

export type Message = { id: string; channel: string; author: string; body: string };

export type Shard = {
  insert(message: Message): Promise<void>;
  /** Newest first, only IDs below `before`. */
  page(channel: string, before: bigint | null, limit: number): Promise<Message[]>;
};

export const isName = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,64}$/.test(value);

/** FNV-1a: the same author always lands on the same shard, on every replica. */
export function shardIndex(author: string, shards: number): number {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(author)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h % shards;
}

/**
 * Messages are sharded by author, so one channel lives on every shard and a channel page is a merge.
 * The ID is made before the write and needs no shard, which is why no write waits for another server.
 */
export function createMessages({ shards, ids }: { shards: Shard[]; ids: { next(): bigint } }) {
  return {
    async post(channel: string, author: string, body: string) {
      const message = { id: ids.next().toString(), channel, author, body };
      await shards[shardIndex(author, shards.length)].insert(message);
      return { ...message, createdAt: decode(BigInt(message.id)).iso };
    },
    /** A page is newest first. `before` is the id of the last message of the previous page. */
    async page(channel: string, limit: number, before: bigint | null) {
      const parts = await Promise.all(shards.map((shard) => shard.page(channel, before, limit)));
      // Every shard returned its own newest `limit`, so the newest `limit` of the union are among them.
      const merged = parts.flat().sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
      const messages = merged.slice(0, limit).map((m) => ({ ...m, createdAt: decode(BigInt(m.id)).iso }));
      return { messages, next: messages.length === limit ? messages[limit - 1].id : null };
    },
  };
}
