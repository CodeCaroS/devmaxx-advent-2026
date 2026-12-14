import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, retryDelay, type Job, type User } from '../src/policy.ts';

const NOW = Date.parse('2026-06-01T21:30:00Z'); // 23:30 in Berlin
const user = (over: Partial<User> = {}): User => ({
  id: 'u1', timeZone: 'Europe/Berlin', quietStart: '22:00', quietEnd: '07:00', optOut: [], marketingCap: 2, deviceToken: 'tok', tokenDisabled: false, ...over,
});
const job = (over: Partial<Job> = {}): Job => ({
  id: 'n1', userId: 'u1', category: 'promo', priority: 'marketing', title: 't', body: 'b', expiresAt: NOW + 48 * 3600_000, attempts: 1, ...over,
});

test('marketing in quiet hours is deferred to the end of the window', () => {
  assert.deepEqual(decide(job(), user(), [], NOW), { action: 'defer', until: Date.parse('2026-06-02T05:00:00Z'), reason: 'quiet_hours' });
});

test('urgent goes through in quiet hours', () => {
  assert.deepEqual(decide(job({ priority: 'urgent', category: 'login_code' }), user(), [], NOW), { action: 'send' });
});

test('settings at send time decide: the user turned quiet hours off after the enqueue', () => {
  assert.deepEqual(decide(job(), user({ quietStart: null, quietEnd: null }), [], NOW), { action: 'send' });
});

test('opt-out per category drops, other categories still go', () => {
  const u = user({ optOut: ['promo'], quietStart: null, quietEnd: null });
  assert.deepEqual(decide(job(), u, [], NOW), { action: 'drop', reason: 'opted_out' });
  assert.deepEqual(decide(job({ category: 'news' }), u, [], NOW), { action: 'send' });
  assert.deepEqual(decide(job({ priority: 'urgent', category: 'promo' }), u, [], NOW), { action: 'drop', reason: 'opted_out' });
});

test('expired is dropped, also if urgent', () => {
  assert.deepEqual(decide(job({ priority: 'urgent', expiresAt: NOW }), user(), [], NOW), { action: 'drop', reason: 'expired' });
});

test('a deferral that ends after the expiry is a drop now', () => {
  const d = decide(job({ expiresAt: Date.parse('2026-06-02T03:00:00Z') }), user(), [], NOW);
  assert.deepEqual(d, { action: 'drop', reason: 'expired_while_deferred_quiet_hours' });
});

test('no token or a disabled token: nothing to send to', () => {
  const free = { quietStart: null, quietEnd: null };
  assert.deepEqual(decide(job(), user({ ...free, deviceToken: null }), [], NOW), { action: 'drop', reason: 'no_token' });
  assert.deepEqual(decide(job({ priority: 'urgent' }), user({ ...free, tokenDisabled: true }), [], NOW), { action: 'drop', reason: 'no_token' });
  assert.deepEqual(decide(job(), undefined, [], NOW), { action: 'drop', reason: 'no_user' });
});

test('frequency cap: deferred until the oldest counted push is 24 h old', () => {
  const free = user({ quietStart: null, quietEnd: null, marketingCap: 2 });
  const h = 3600_000;
  const recent = [NOW - 20 * h, NOW - 5 * h];
  assert.deepEqual(decide(job(), free, recent, NOW), { action: 'defer', until: NOW + 4 * h, reason: 'frequency_cap' });
  assert.deepEqual(decide(job(), free, [NOW - 5 * h], NOW), { action: 'send' });
  // three in the window and cap 2: the second most recent one decides
  assert.deepEqual(decide(job(), free, [NOW - 22 * h, NOW - 20 * h, NOW - 5 * h], NOW), { action: 'defer', until: NOW + 4 * h, reason: 'frequency_cap' });
  assert.deepEqual(decide(job({ priority: 'urgent' }), free, recent, NOW), { action: 'send' }, 'urgent ignores the cap');
  assert.deepEqual(decide(job(), { ...free, marketingCap: 0 }, recent, NOW), { action: 'send' }, '0 = no cap');
});

test('quiet hours and cap together: the later end wins', () => {
  const recent = [NOW - 23 * 3600_000, NOW - 1000];
  const d = decide(job(), user({ marketingCap: 2 }), recent, NOW);
  assert.equal(d.action, 'defer');
  assert.equal((d as { until: number }).until, Date.parse('2026-06-02T05:00:00Z')); // 07:00 Berlin is later than 1 h from now
});

test('retry delay doubles, is jittered between 50 and 100 %, capped, and honours Retry-After', () => {
  assert.equal(retryDelay(1, 1000, 60_000, () => 1), 1000);
  assert.equal(retryDelay(1, 1000, 60_000, () => 0), 500);
  assert.equal(retryDelay(4, 1000, 60_000, () => 1), 8000);
  assert.equal(retryDelay(20, 1000, 60_000, () => 1), 60_000);
  assert.equal(retryDelay(1, 1000, 60_000, () => 1, 30_000), 30_000);
  assert.equal(retryDelay(5, 1000, 60_000, () => 0, 3000), 8000, 'Retry-After is a minimum, not a replacement');
});
