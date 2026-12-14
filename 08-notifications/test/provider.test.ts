import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createProvider, retryAfterMs } from '../src/provider-client.ts';
import { createFakeProvider } from '../src/provider.ts';

const job = { id: 'n1', userId: 'u1', category: 'promo', priority: 'urgent' as const, title: 't', body: 'b', expiresAt: 0, attempts: 1 };

async function start(config: Parameters<typeof createFakeProvider>[0]) {
  const fake = createFakeProvider({ latencyMs: 0, jitterMs: 0, ...config });
  fake.server.listen(0, '127.0.0.1');
  await new Promise((resolve) => fake.server.once('listening', resolve));
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  return { ...fake, client: createProvider(url, 1000), url, close: () => (fake.server.closeAllConnections(), fake.server.close()) };
}

test('accepted, and the provider sees the stable id', async () => {
  const p = await start({});
  assert.deepEqual(await p.client.send(job, 'tok', 0), { kind: 'sent' });
  assert.deepEqual([...p.copies], [['n1', 1]]);
  p.close();
});

test('accepted but the response is lost: the client cannot tell and asks for a retry; the retry is a duplicate at the provider', async () => {
  const p = await start({ lostRate: 1 });
  const first = await p.client.send(job, 'tok', 0);
  assert.equal(first.kind, 'retry');
  assert.equal(p.copies.get('n1'), 1, 'the provider has it');
  p.cfg.lostRate = 0;
  assert.deepEqual(await p.client.send(job, 'tok', 0), { kind: 'sent' });
  assert.equal(p.copies.get('n1'), 2);
  p.close();
});

test('429 with Retry-After in seconds', async () => {
  const p = await start({ rate429: 1, retryAfterSec: 7 });
  assert.deepEqual(await p.client.send(job, 'tok', 0), { kind: 'retry', error: 'HTTP 429', throttled: true, retryAfterMs: 7000 });
  p.close();
});

test('500 is retried, an invalid token is permanent for the token', async () => {
  const p = await start({ errorRate: 1 });
  assert.equal((await p.client.send(job, 'tok', 0)).kind, 'retry');
  assert.equal(p.copies.size, 0, 'a 500 accepted nothing');
  assert.deepEqual(await p.client.send(job, 'invalid-token-1', 0), { kind: 'invalid_token' });
  p.close();
});

test('a provider slower than the timeout counts as a retryable failure', async () => {
  const p = await start({ latencyMs: 300 });
  const slow = createProvider(p.url, 50);
  assert.equal((await slow.send(job, 'tok', 0)).kind, 'retry');
  p.close();
});

test('the real rate limit of the provider answers 429 above the limit', async () => {
  // The limit counts per wall-clock second. Five calls fall into at most two seconds, so one second gets 3 or more: a 429 is certain.
  const p = await start({ maxPerSecond: 2 });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => p.client.send(job, 'tok', 0)));
  assert.ok(results.filter((r) => r.kind === 'retry').length >= 1);
  p.close();
});

test('Retry-After as HTTP date, in the past, and junk', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  assert.equal(retryAfterMs('Mon, 01 Jun 2026 12:00:30 GMT', now), 30_000);
  assert.equal(retryAfterMs('Mon, 01 Jun 2026 11:00:00 GMT', now), 0);
  assert.equal(retryAfterMs('soon', now), undefined);
  assert.equal(retryAfterMs(null, now), undefined);
});
