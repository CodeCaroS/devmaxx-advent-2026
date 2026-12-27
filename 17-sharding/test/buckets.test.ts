import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketOf, BUCKETS, planMoves } from '../src/buckets.ts';
import { parseShards } from '../src/cluster.ts';

const even = (shards: string[]) => new Map(Array.from({ length: BUCKETS }, (_, b) => [b, shards[b % shards.length]]));
function apply(owner: Map<number, string>, active: string[]) {
  const moves = planMoves(owner, active);
  const next = new Map(owner);
  for (const m of moves) {
    assert.equal(next.get(m.bucket), m.source);
    next.set(m.bucket, m.target);
  }
  const counts = active.map((s) => [...next.values()].filter((v) => v === s).length);
  return { moves, next, counts };
}

test('the bucket of a customer never changes and customers spread evenly', () => {
  assert.equal(bucketOf('alice'), bucketOf('alice'));
  assert.equal(bucketOf('alice'), 0x2bd806c9 % BUCKETS, 'fixed value: a changed hash would lose every customer');
  const counts = new Array(BUCKETS).fill(0);
  for (let i = 0; i < 256_000; i++) counts[bucketOf(`customer-${i}`)]++;
  assert.ok(Math.min(...counts) > 850 && Math.max(...counts) < 1150);
});

test('adding a shard moves only its share', () => {
  const { moves, counts } = apply(even(['a', 'b', 'c']), ['a', 'b', 'c', 'd']);
  assert.equal(moves.length, 64);
  assert.ok(moves.every((m) => m.target === 'd'));
  assert.deepEqual(counts, [64, 64, 64, 64]);
});

test('removing a shard empties it; a balanced cluster stays as it is', () => {
  const { moves, next } = apply(even(['a', 'b', 'c', 'd']), ['a', 'b', 'c']);
  assert.equal(moves.length, 64);
  assert.ok(![...next.values()].includes('d'));
  assert.deepEqual(planMoves(next, ['a', 'b', 'c']), []);
  assert.throws(() => planMoves(next, []));
});

test('any start leads to an even spread', () => {
  for (let round = 0; round < 50; round++) {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const owner = new Map(Array.from({ length: BUCKETS }, (_, b) => [b, names[Math.floor(Math.random() ** 2 * 5)]]));
    const { counts } = apply(owner, names.slice(0, 1 + (round % 5)));
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
  }
});

test('shard list', () => assert.deepEqual([...parseShards('a=postgres://x?y=1, b=postgres://z')], [['a', 'postgres://x?y=1'], ['b', 'postgres://z']]));
