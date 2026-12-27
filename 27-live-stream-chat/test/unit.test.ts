import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBucket } from '../src/bucket.ts';
import { visible } from '../src/hub.ts';
import { isAfter, type Event } from '../src/log.ts';

test('positions are compared as numbers', () => {
  assert.ok(isAfter('1000-10', '1000-9'));
  assert.ok(isAfter('10000-0', '9999-5'));
  assert.ok(!isAfter('1000-1', '1000-1'));
});

test('newcomers see neither removed messages nor those of banned people, but later ones of the same name', () => {
  const say = (id: number, user: string): Event => ({ id: `${id}-0`, user, text: 'hi' });
  const events: Event[] = [say(1, 'ann'), say(2, 'bob'), say(3, 'cat'), { id: '4-0', removed: '1-0' }, { id: '5-0', banned: 'bob' }, say(6, 'dan')];
  assert.deepEqual(visible(events, 10).map((e) => e.id), ['3-0', '6-0']);
  assert.deepEqual(visible(events, 1).map((e) => e.id), ['6-0']);
});

test('bucket: three at once, then one per second', () => {
  let now = 5000;
  const wait = createBucket(1000, 3, () => now);
  assert.deepEqual([wait(), wait(), wait(), wait()], [0, 0, 0, 1000]);
  now += 1000;
  assert.deepEqual([wait(), wait()], [0, 1000]);
  now += 60_000;
  assert.deepEqual([wait(), wait(), wait(), wait()], [0, 0, 0, 1000]);
});
