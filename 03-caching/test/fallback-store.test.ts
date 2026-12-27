import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Store } from '../src/cache.ts';
import { withLocalFallback } from '../src/fallback-store.ts';

function sharedStore() {
  const data = new Map<string, string>();
  const calls: string[] = [];
  let up = true;
  const run = async <R>(name: string, fn: () => R) => {
    calls.push(name);
    if (!up) throw new Error('down');
    return fn();
  };
  const store: Store = {
    get: (key) => run('get', () => data.get(key) ?? null),
    set: (key, value) => run('set', () => data.set(key, value)),
    del: (key) => run('del', () => data.delete(key)),
  };
  return { store, data, calls, setUp: (value: boolean) => (up = value) };
}

const setup = (maxEntries = 100) => {
  let clock = 0;
  const shared = sharedStore();
  const fallback = withLocalFallback(shared.store, { maxEntries, ttlMs: 5_000, retryAfterMs: 1_000, now: () => clock });
  return { ...shared, ...fallback, tick: (ms: number) => (clock += ms) };
};

test('uses the shared store while it works', async () => {
  const { store, data } = setup();
  await store.set('a', '1', 60_000);
  assert.equal(data.get('a'), '1');
  assert.equal(await store.get('a'), '1');
});

test('in an outage, answers from local memory and skips the shared store for a while', async () => {
  const { store, setUp, calls, stats, tick } = setup();
  setUp(false);
  assert.equal(await store.get('a'), null); // one failed attempt
  await store.set('a', '1', 60_000);
  assert.equal(await store.get('a'), '1');
  assert.equal(calls.length, 1, 'only the first call waits for the shared store');
  assert.equal(stats.localHits, 1);
  tick(1_000);
  await store.get('a'); // retry after the pause, still down
  assert.equal(calls.length, 2);
});

test('local entries expire after at most the local TTL', async () => {
  const { store, setUp, tick } = setup();
  setUp(false);
  await store.get('x');
  await store.set('a', '1', 60_000);
  tick(4_999);
  assert.equal(await store.get('a'), '1');
  tick(1);
  assert.equal(await store.get('a'), null);
});

test('local memory keeps only the most recently used entries', async () => {
  const { store, setUp } = setup(2);
  setUp(false);
  await store.get('x');
  await store.set('a', '1', 60_000);
  await store.set('b', '2', 60_000);
  await store.get('a'); // a is now newer than b
  await store.set('c', '3', 60_000);
  assert.equal(await store.get('a'), '1');
  assert.equal(await store.get('b'), null);
  assert.equal(await store.get('c'), '3');
});

test('a price change during the outage is removed from the shared store on recovery', async () => {
  const { store, data, setUp, tick } = setup();
  await store.set('product:1', 'old', 60_000);
  setUp(false);
  await store.del('product:1'); // the shared store missed this
  setUp(true);
  tick(1_000);
  assert.equal(await store.get('product:1'), null, 'not the old value');
  assert.equal(data.has('product:1'), false);
});

test('after recovery the shared store is the truth again', async () => {
  const { store, setUp, tick, data } = setup();
  setUp(false);
  await store.get('x');
  await store.set('a', 'local', 60_000);
  setUp(true);
  tick(1_000);
  data.set('a', 'shared');
  assert.equal(await store.get('a'), 'shared');
  setUp(false);
  tick(1_000);
  assert.equal(await store.get('a'), null, 'local entries were dropped');
});

test('a value whose write hangs in the shared store is not kept locally if it was deleted meanwhile', async () => {
  let fail!: () => void;
  const hanging: Store = {
    get: async () => { throw new Error('down'); },
    set: () => new Promise((_, reject) => (fail = () => reject(new Error('timeout')))),
    del: async () => { throw new Error('down'); },
  };
  const { store } = withLocalFallback(hanging, { maxEntries: 10, ttlMs: 5_000, retryAfterMs: 1_000 });
  const old = store.set('price', '100', 60_000);
  await store.del('price'); // the price changed
  fail();
  await old;
  assert.equal(await store.get('price'), null);
  await store.set('price', '200', 60_000);
  assert.equal(await store.get('price'), '200');
});
