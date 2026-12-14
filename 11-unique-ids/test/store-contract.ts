import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { LeaseStore } from '../src/lease.ts';

/** Rules every LeaseStore must follow; run against the in-memory model and against real Postgres. */
export async function leaseStoreContract(t: TestContext, store: LeaseStore, advance: (ms: number) => Promise<void>, ttlMs: number) {
  const owners = new Map<number, string>();
  const take = async (name: string, floor: number) => {
    const got = await store.acquire(name, ttlMs, floor);
    if (got) owners.set(got.worker, name);
    return got;
  };
  /** Takes numbers until `worker` comes up (least recently used first, so that can be the last one). */
  const takeUntil = async (prefix: string, worker: number, floor: number) => {
    for (let i = 0; i < 1100; i++) {
      const got = await take(`${prefix}${i}`, floor);
      if (got?.worker === worker) return got;
    }
    return null;
  };

  await t.test('parallel starters get different numbers; 1024 exist, the next starter gets none', async () => {
    const got = await Promise.all(Array.from({ length: 40 }, (_, i) => take(`p${i}`, 10)));
    assert.equal(new Set(got.map((g) => g?.worker)).size, 40);
    assert.ok(got.every((g) => g !== null));
    for (let from = 40; from < 1024; from += 64) {
      const chunk = await Promise.all(Array.from({ length: Math.min(64, 1024 - from) }, (_, i) => take(`p${from + i}`, 10)));
      assert.ok(chunk.every((g) => g !== null), `starters from ${from}`);
    }
    assert.equal(await take('late', 10), null);
  });

  await t.test('renew works for the owner only', async () => {
    const [worker, owner] = [...owners][0];
    assert.equal(await store.renew(worker, 'someone-else', ttlMs, 20), false);
    assert.equal(await store.renew(worker, owner, ttlMs, 20), true);
  });

  await t.test('after expiry the number is free again and carries the floor the last holder recorded', async () => {
    const owner = owners.get(5)!;
    assert.equal(await store.renew(5, owner, ttlMs, 777), true);
    await advance(ttlMs + 100);
    const got = await takeUntil('q', 5, 900);
    assert.equal(got?.floorTs, 777);
  });

  await t.test('release hands the number back with the exact floor, and the old owner can no longer renew', async () => {
    const owner = owners.get(5)!;
    assert.equal(await store.renew(5, owner, ttlMs, 1000), true);
    await store.release(5, owner, 950);
    assert.equal(await store.renew(5, owner, ttlMs, 1000), false);
    const got = await takeUntil('r', 5, 960);
    assert.equal(got?.floorTs, 950);
  });
}
