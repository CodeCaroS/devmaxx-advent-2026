import { createHash } from 'node:crypto';

/** Fixed forever: customers belong to a bucket, only buckets move between shards. */
export const BUCKETS = 256;

export const bucketOf = (customerId: string) => createHash('sha256').update(customerId).digest().readUInt32BE(0) % BUCKETS;

/** An order id carries its bucket, so an order is found without knowing the customer and without a lookup table. */
export const bucketOfOrder = (orderId: string) => Number(orderId.split('-', 1)[0]);

export interface Move {
  bucket: number;
  source: string;
  target: string;
}

/** Fewest moves that leave every active shard with the same number of buckets (give or take one) and the others empty. */
export function planMoves(owner: ReadonlyMap<number, string>, active: string[]): Move[] {
  if (!active.length) throw new Error('At least one active shard is needed');
  const held = new Map<string, number[]>(active.map((s) => [s, []]));
  for (const [bucket, shard] of [...owner].sort(([a], [b]) => a - b)) held.set(shard, [...(held.get(shard) ?? []), bucket]);
  const base = Math.floor(owner.size / active.length);
  // The fullest shards keep the extra bucket: that saves a move.
  const order = [...active].sort((a, b) => held.get(b)!.length - held.get(a)!.length);
  const quota = new Map(order.map((s, i) => [s, base + (i < owner.size % active.length ? 1 : 0)]));
  const surplus = [...held].flatMap(([source, buckets]) => buckets.slice(quota.get(source) ?? 0).map((bucket) => ({ bucket, source })));
  const moves: Move[] = [];
  for (const target of active) {
    for (let free = quota.get(target)! - held.get(target)!.length; free > 0; free--) moves.push({ ...surplus.shift()!, target });
  }
  return moves;
}
