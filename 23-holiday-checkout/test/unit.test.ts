import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBreaker } from '../src/breaker.ts';
import { retryDelayMs } from '../src/cashier.ts';

test('breaker: opens at half failures, one trial call, closes on success', () => {
  let now = 1000;
  const b = createBreaker({ window: 4, openMs: 100, now: () => now });
  for (const ok of [false, true, true, false]) b.record(ok);
  assert.ok(b.open);
  assert.equal(b.permits(10), 0);
  now += 100;
  assert.equal(b.permits(10), 1);
  b.started();
  assert.equal(b.permits(10), 0, 'only one trial at a time');
  b.record(false);
  assert.equal(b.permits(10), 0);
  now += 100;
  assert.equal(b.permits(10), 1);
  b.started();
  b.record(true);
  assert.ok(!b.open);
  assert.equal(b.permits(10), 10);
});

test('breaker: single failures do not open it', () => {
  const b = createBreaker({ window: 4 });
  for (let i = 0; i < 40; i++) b.record(i % 4 !== 0);
  assert.ok(!b.open);
});

test('retry delays grow and end at 30 seconds', () => {
  assert.deepEqual([1, 2, 3, 6, 99].map((n) => retryDelayMs(n, 1)), [1000, 2000, 4000, 30_000, 30_000]);
  assert.equal(retryDelayMs(1, 0), 500);
});
