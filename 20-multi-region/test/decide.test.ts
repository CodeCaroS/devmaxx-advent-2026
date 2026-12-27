import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, HANDOVER_GRACE_MS, type Lease, type Role } from '../src/decide.ts';
import { HttpError } from '../src/http.ts';
import { createOrders } from '../src/orders.ts';
import type { Pools } from '../src/pools.ts';

const lease = (over: Partial<Lease> = {}): Lease => ({ holder: 'eu', epoch: 3, remainingMs: 4000, wanted: null, ...over });
const never = () => false;
const always = () => true;

test('normal operation: the holder renews, the other region waits', () => {
  assert.equal(decide('eu', lease(), 'primary', never), 'renew');
  assert.equal(decide('us', lease(), 'copy', always), 'wait');
  assert.equal(decide('eu', lease({ remainingMs: -50 }), 'primary', never), 'renew', 'a bit late, but nobody has taken it');
});

test('outage: the other region takes over, but only after the lease has run out', () => {
  assert.equal(decide('us', lease({ remainingMs: 1 }), 'copy', never), 'wait');
  assert.equal(decide('us', lease({ remainingMs: 0 }), 'copy', never), 'take');
  assert.equal(decide('us', lease({ remainingMs: -5000 }), 'down', never), 'wait', 'without data there is nothing to take over with');
  assert.equal(decide('us', lease({ remainingMs: -5000 }), 'primary', never), 'wait', 'a leftover primary has its own version of history');
  assert.equal(decide('us', lease({ holder: 'us' }), 'copy', never), 'promote');
});

test('a holder without a working database lets go', () => {
  assert.equal(decide('eu', lease(), 'down', never), 'wait');
});

test('handover: no renewal, and the new region waits for the last byte, but not forever', () => {
  const wanted = (remainingMs: number) => lease({ remainingMs, wanted: 'us' });
  assert.equal(decide('eu', wanted(4000), 'primary', never), 'wait');
  assert.equal(decide('us', wanted(4000), 'copy', always), 'wait');
  assert.equal(decide('us', wanted(-100), 'copy', never), 'wait');
  assert.equal(decide('us', wanted(-100), 'copy', always), 'take');
  assert.equal(decide('eu', wanted(-100), 'primary', never), 'wait');
  // The new region does not manage it: the old one goes on instead of losing orders or standing still.
  assert.equal(decide('eu', wanted(-HANDOVER_GRACE_MS), 'primary', never), 'cancel');
  assert.equal(decide('us', wanted(-HANDOVER_GRACE_MS), 'copy', never), 'wait');
  // The old region is gone as well: an outage like any other.
  assert.equal(decide('us', wanted(-2 * HANDOVER_GRACE_MS), 'copy', never), 'take');
});

test('at no point do both regions act as the one in charge', () => {
  for (const holder of ['eu', 'us'] as const) for (const remainingMs of [-20_000, -10_000, -1, 0, 1, 5000]) for (const wanted of [null, 'eu', 'us'] as const)
    for (const a of ['primary', 'copy', 'down'] as Role[]) for (const b of ['primary', 'copy', 'down'] as Role[]) {
      const l = lease({ holder, remainingMs, wanted });
      const actions = [decide('eu', l, a, always), decide('us', l, b, always)];
      if (actions.includes('renew')) assert.ok(!actions.includes('take') || remainingMs <= 0, JSON.stringify({ l, a, b }));
      assert.ok(actions.filter((x) => x === 'renew').length <= 1);
      assert.ok(actions.filter((x) => x === 'take').length <= 1);
    }
});

test('an order is only confirmed if the lease still holds after the commit', async () => {
  const answers = [{ region: 'eu', epoch: 3 }, null];
  const pools = { eu: { query: async () => ({}) } } as unknown as Pools;
  const orders = createOrders('eu', pools, { writer: () => answers.shift() as any });
  await assert.rejects(orders.create('x', 'book'), (e: HttpError) => e.status === 503);
  const none = createOrders('eu', pools, { writer: () => null });
  await assert.rejects(none.create('x', 'book'), (e: HttpError) => e.status === 503);
  const good = createOrders('eu', pools, { writer: () => ({ region: 'eu', epoch: 3 }) });
  assert.equal((await good.create('x', 'book')).epoch, 3);
});
