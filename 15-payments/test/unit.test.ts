import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entriesFor, feeCents } from '../src/ledger.ts';
import { createPayments } from '../src/payments.ts';
import { createProviderClient } from '../src/provider-client.ts';
import { createFakeProvider } from '../src/provider.ts';
import { createApp } from '../src/server.ts';
import type { Operation, Store } from '../src/store.ts';
import { sign, verify } from '../src/webhook.ts';
import { serve } from './helpers.ts';

test('every booking adds up to zero, for every amount', () => {
  for (const kind of ['charge', 'refund'] as const) {
    for (const cents of [1, 2, 24, 25, 26, 99, 1999, 123_457, 100_000_000]) {
      const entries = entriesFor(kind, cents);
      assert.equal(entries.reduce((s, e) => s + e.cents, 0), 0, `${kind} ${cents}`);
      assert.ok(entries.every((e) => e.cents !== 0 && Number.isSafeInteger(e.cents)));
    }
  }
  assert.throws(() => entriesFor('charge', 10.5));
  assert.throws(() => entriesFor('charge', 0));
});

test('fee: 2.5 % half up plus 25 cents, capped at the payment', () => {
  assert.equal(feeCents(10_000), 275);
  assert.equal(feeCents(20), 20);
  assert.equal(feeCents(1020), 51); // 25.5 is rounded up to 26
});

test('webhook signature: valid, changed, expired, garbage', () => {
  const now = 1_800_000_000_000;
  const header = sign('s', '{"a":1}', now / 1000);
  assert.equal(verify('s', '{"a":1}', header, now), true);
  assert.equal(verify('s', '{"a":2}', header, now), false);
  assert.equal(verify('other', '{"a":1}', header, now), false);
  assert.equal(verify('s', '{"a":1}', header, now + 301_000), false);
  assert.equal(verify('s', '{"a":1}', undefined, now), false);
  assert.equal(verify('s', '{"a":1}', 't=1,v1=zz', now), false);
});

test('the client tells "no" from "unknown"', async (t) => {
  let roll = 0.5;
  const fake = createFakeProvider({ latencyMs: 0, errorRate: 0.1, lostRate: 0.2, random: () => roll });
  const { base } = await serve(t, fake.server);
  const client = createProviderClient(base, 200);
  const first = await client.execute('k1', 'charge', 1000, null);
  assert.ok(first !== 'unknown' && first.ok);
  assert.deepEqual(await client.execute('k1', 'charge', 1000, null), first, 'same key, same answer');
  assert.deepEqual(await client.execute('k2', 'charge', 1013, null), { ok: false, reason: 'card_declined' });
  roll = 0.05;
  assert.equal(await client.execute('k3', 'charge', 1000, null), 'unknown', 'a 500 says nothing about the money');
  roll = 0.15;
  assert.equal(await client.execute('k4', 'charge', 1000, null), 'unknown', 'timeout');
  assert.ok(fake.done.has('k4'), 'and yet the card was charged');
  assert.equal(await createProviderClient('http://127.0.0.1:1', 200).execute('k', 'charge', 1, null), 'unknown', 'not reachable');
});

test('HTTP: missing key, bad amounts, wrong signature', async (t) => {
  const op: Operation = { id: '00000000-0000-4000-8000-000000000001', kind: 'charge', chargeId: null, orderId: 'o', amountCents: 5, status: 'processing', failure: null };
  const store = { beginCharge: async () => ({ operation: op, created: false }), settle: async () => true } as unknown as Store;
  const call = await serve(t, createApp({ store, payments: createPayments(store, { execute: async () => 'unknown' }), webhookSecret: 's' }));
  const key = { 'idempotency-key': 'key-12345' };
  assert.equal((await call('POST', '/payments', { orderId: 'o', amountCents: 5 })).status, 400);
  for (const amountCents of [0, -5, 1.5, '5', null, 1e12]) assert.equal((await call('POST', '/payments', { orderId: 'o', amountCents }, key)).status, 400, String(amountCents));
  assert.equal((await call('POST', '/payments', { orderId: 'o', amountCents: 5 }, key)).status, 202, 'open result');
  assert.equal((await call('POST', '/webhooks/provider', { key: op.id, ref: 'r' })).status, 401);
  const signature = sign('s', JSON.stringify({ key: op.id, ref: 'r' }), Math.floor(Date.now() / 1000));
  assert.equal((await call('POST', '/webhooks/provider', { key: op.id, ref: 'r' }, { 'x-signature': signature })).status, 200);
});
