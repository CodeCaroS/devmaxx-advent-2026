import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorker, type WorkerConfig } from '../src/worker.ts';
import { fakeProvider, fakeQueue, user } from './fakes.ts';

const config: WorkerConfig = { concurrency: 4, leaseMs: 30_000, maxAttempts: 3, backoffBaseMs: 1000, backoffCapMs: 60_000, marketingFloor: 1, urgentReserve: 2 };

function setup(opts: Parameters<typeof fakeQueue>[0] = {}, script?: Parameters<typeof fakeProvider>[0]) {
  const q = fakeQueue(opts);
  q.users.set('u1', user());
  const p = fakeProvider(script);
  let t = 1_000_000;
  const w = createWorker({ queue: q.queue, provider: p.provider, now: () => t, random: () => 1, config, log: () => {} });
  const run = async () => (await w.tick(), await w.idle());
  return { ...q, ...p, w, run, advance: (ms: number) => (t += ms), now: () => t };
}

test('a sent job is recorded as sent with the provider call made once and the job id as stable id', async () => {
  const s = setup();
  const row = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(s.rows.get(row.id)!.state, 'sent');
  assert.deepEqual(s.calls, [{ id: row.id, token: 'tok' }]);
});

test('urgent is claimed before marketing, and the urgent job never waits behind a campaign', async () => {
  const s = setup();
  for (let i = 0; i < 50; i++) s.add('marketing', {}, s.now() - 10_000);
  const urgent = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(s.rows.get(urgent.id)!.state, 'sent');
  assert.equal(s.calls.length, config.concurrency, 'the free slots are used, urgent among them');
});

test('urgent backlog does not starve marketing: the floor still gets through', async () => {
  const s = setup();
  for (let i = 0; i < 40; i++) s.add('urgent', {}, s.now());
  const m = s.add('marketing', {}, s.now());
  for (let round = 0; round < 3; round++) await s.run();
  assert.equal(s.rows.get(m.id)!.state, 'sent');
  assert.ok([...s.rows.values()].filter((r) => r.priority === 'urgent' && r.state === 'pending').length > 0, 'urgent backlog is still there');
});

test('rate limit: marketing may not use the tokens reserved for urgent', async () => {
  const s = setup({ tokens: 3 });
  for (let i = 0; i < 10; i++) s.add('marketing', {}, s.now());
  await s.run();
  assert.equal(s.calls.length, 1, '3 tokens minus the reserve of 2');
  const urgent = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(s.rows.get(urgent.id)!.state, 'sent', 'the reserve was left for it');
  assert.equal(s.state.tokens, 1);
});

test('unused tokens are given back', async () => {
  const s = setup({ tokens: 10 });
  await s.run();
  assert.equal(s.state.tokens, 10);
});

test('marketing in quiet hours is deferred without using an attempt, and sent after the window', async () => {
  const s = setup();
  s.users.set('u1', user({ timeZone: 'Europe/Berlin', quietStart: '22:00', quietEnd: '07:00' }));
  s.advance(Date.parse('2026-06-01T21:30:00Z') - s.now());
  const row = s.add('marketing', { expiresAt: s.now() + 86_400_000 }, s.now());
  await s.run();
  assert.equal(s.calls.length, 0);
  assert.equal(row.state, 'pending');
  assert.equal(row.attempts, 0);
  assert.equal(row.runAt, Date.parse('2026-06-02T05:00:00Z'));
  await s.run();
  assert.equal(s.calls.length, 0, 'not due yet');
  s.advance(Date.parse('2026-06-02T05:00:00Z') - s.now());
  await s.run();
  assert.equal(row.state, 'sent');
});

test('urgent goes through in quiet hours', async () => {
  const s = setup();
  s.users.set('u1', user({ timeZone: 'UTC', quietStart: '00:00', quietEnd: '23:59' }));
  const row = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(row.state, 'sent');
});

test('settings are read at send time: opt-out after the enqueue drops the job', async () => {
  const s = setup();
  const row = s.add('marketing', {}, s.now());
  s.users.set('u1', user({ optOut: ['promo'] }));
  await s.run();
  assert.equal(row.state, 'dropped');
  assert.equal(row.reason, 'opted_out');
  assert.equal(s.calls.length, 0);
});

test('an expired job is dropped, not sent late', async () => {
  const s = setup();
  const row = s.add('urgent', { expiresAt: s.now() - 1 }, s.now() - 600_000);
  await s.run();
  assert.equal(row.state, 'dropped');
  assert.equal(row.reason, 'expired');
  assert.equal(s.calls.length, 0);
});

test('a failure is retried with backoff and Retry-After, then sent', async () => {
  const s = setup({}, (_job, call) => (call === 1 ? { kind: 'retry', error: 'HTTP 503' } : call === 2 ? { kind: 'retry', error: 'HTTP 429', retryAfterMs: 20_000, throttled: true } : { kind: 'sent' }));
  const row = s.add('urgent', { expiresAt: s.now() + 3600_000 }, s.now());
  await s.run();
  assert.equal(row.state, 'pending');
  assert.equal(row.runAt - s.now(), 1000, 'first retry after the base delay (random = 1)');
  await s.run();
  assert.equal(s.calls.length, 1, 'not due yet');
  s.advance(1000);
  await s.run();
  assert.equal(row.runAt - s.now(), 20_000, 'Retry-After is longer than the backoff step of 2 s');
  s.advance(20_000);
  await s.run();
  assert.equal(row.state, 'sent');
  assert.equal(row.attempts, 3);
});

test('after max attempts the job is dead and keeps the last error', async () => {
  const s = setup({}, () => ({ kind: 'retry', error: 'HTTP 500' }));
  const row = s.add('urgent', { expiresAt: s.now() + 1e9 }, s.now());
  for (let i = 0; i < 3; i++) (await s.run(), s.advance(10_000));
  assert.equal(row.state, 'dead');
  assert.equal(row.reason, 'max_attempts');
  assert.equal(row.lastError, 'HTTP 500');
  assert.equal(s.calls.length, 3);
});

test('an invalid device token disables the token and drops the job; later jobs are not even tried', async () => {
  const s = setup({}, () => ({ kind: 'invalid_token' }));
  const a = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(a.reason, 'invalid_token');
  assert.deepEqual(s.disabled, ['u1']);
  const b = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(b.reason, 'no_token');
  assert.equal(s.calls.length, 1);
});

test('a permanent error is dead at once', async () => {
  const s = setup({}, () => ({ kind: 'permanent', error: 'HTTP 400' }));
  const row = s.add('urgent', {}, s.now());
  await s.run();
  assert.equal(row.state, 'dead');
  assert.equal(row.reason, 'permanent_error');
});

test('a crashed worker: the lease runs out, another worker sends the job', async () => {
  const s = setup();
  const row = s.add('urgent', {}, s.now());
  await s.queue.claim('urgent', 1, s.now(), config.leaseMs); // the worker that dies right after the claim
  await s.run();
  assert.equal(s.calls.length, 0, 'the lease is still valid');
  s.advance(config.leaseMs);
  await s.run();
  assert.equal(row.state, 'sent');
  assert.equal(row.attempts, 2);
});

test('a job that kills every worker ends dead instead of looping forever', async () => {
  const s = setup();
  const row = s.add('urgent', {}, s.now());
  for (let i = 0; i < config.maxAttempts; i++) (await s.queue.claim('urgent', 1, s.now(), config.leaseMs), s.advance(config.leaseMs));
  await s.run();
  assert.equal(row.state, 'dead');
  assert.equal(s.calls.length, 0);
});

test('a slow worker whose lease was taken over cannot overwrite the new result', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const s = setup({}, async (_job, call) => (call === 1 ? (await gate, { kind: 'retry', error: 'late failure' }) : { kind: 'sent' }));
  const row = s.add('urgent', {}, s.now());
  await s.w.tick(); // worker A is inside the provider call
  s.advance(config.leaseMs);
  await s.w.tick(); // worker B takes over after the lease ran out and succeeds
  while (row.state !== 'sent') await new Promise((resolve) => setImmediate(resolve));
  assert.equal(row.state, 'sent');
  release();
  await s.w.idle();
  assert.equal(row.state, 'sent', 'A found its claim gone');
  assert.equal(s.calls.length, 2, 'the duplicate send is the price of at-least-once');
});

test('frequency cap holds inside one batch: four marketing jobs for one user, cap 2', async () => {
  const s = setup();
  s.users.set('u1', user({ marketingCap: 2 }));
  const rows = Array.from({ length: 4 }, () => s.add('marketing', { expiresAt: s.now() + 48 * 3600_000 }, s.now()));
  await s.run();
  assert.equal(s.calls.length, 2, 'the provider got two pushes, not four');
  assert.equal(rows.filter((r) => r.state === 'sent').length, 2);
  assert.equal(rows.filter((r) => r.state === 'pending' && r.runAt === s.now() + 24 * 3600_000).length, 2, 'the others wait for the window');
});

test('the rate limit is the bottleneck: marketing still gets its share', async () => {
  const s = setup({ tokens: 0 });
  for (let i = 0; i < 100; i++) s.add('urgent', {}, s.now());
  for (let i = 0; i < 100; i++) s.add('marketing', {}, s.now());
  for (let round = 0; round < 50; round++) {
    s.state.tokens += 1; // far fewer than the 4 free slots
    await s.run();
  }
  const sent = [...s.rows.values()].filter((r) => r.state === 'sent' && r.priority === 'marketing').length;
  assert.equal(s.calls.length, 50, 'no token is wasted');
  assert.ok(sent >= 8 && sent <= 13, `about a fifth, not ${sent}`);
});

test('an error while claiming marketing does not strand the urgent jobs already claimed', async () => {
  const s = setup();
  const row = s.add('urgent', {}, s.now());
  const claim = s.queue.claim;
  s.queue.claim = async (priority, ...rest) => {
    if (priority === 'marketing') throw new Error('database gone');
    return claim(priority, ...rest);
  };
  await s.run();
  assert.equal(row.state, 'sent');
});
