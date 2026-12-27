import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createPayments } from '../src/payments.ts';
import { connect } from '../src/pg.ts';
import type { Outcome, Provider } from '../src/provider-client.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema, sleep } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };

/** A provider in memory that carries out each key once. answer decides what the caller gets to hear. */
function bank(answer: (key: string, call: number, real: Outcome) => Outcome = (_k, _c, real) => real) {
  const done = new Map<string, number>();
  let calls = 0;
  const provider: Provider = {
    async execute(key, kind, cents) {
      calls++;
      await sleep(5);
      done.set(key, kind === 'charge' ? cents : -cents);
      return answer(key, calls, { ok: true, ref: `r-${key}` });
    },
  };
  return { provider, total: () => [...done.values()].reduce((a, b) => a + b, 0), done, calls: () => calls };
}

async function start(t: TestContext, b = bank(), leaseMs = 50) {
  const db = await connect(await freshSchema(t), SCHEMA, 20);
  t.after(() => db.close());
  const store = createStore(db, leaseMs);
  return { db, store, payments: createPayments(store, b.provider), bank: b };
}

test('30 parallel requests with one key charge once', options, async (t) => {
  const { payments, store, bank } = await start(t, undefined, 5000);
  const results = await Promise.all(Array.from({ length: 30 }, () => payments.charge('key-1', 'order-1', 1999)));
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  assert.equal(bank.calls(), 1);
  const audit = await store.audit();
  assert.deepEqual([audit.charges, audit.sum, audit.accounts.provider_receivable], [1, 0, 1999]);
});

test('one order with a new key per try is still paid once; a failed one may be tried again', options, async (t) => {
  let decline = true;
  const { payments } = await start(t, bank((_k, _c, real) => (decline ? { ok: false, reason: 'card_declined' } : real)));
  assert.equal((await payments.charge('key-1', 'order-1', 500)).status, 'failed');
  decline = false;
  assert.equal((await payments.charge('key-2', 'order-1', 500)).status, 'succeeded');
  await assert.rejects(payments.charge('key-3', 'order-1', 500), { status: 409 });
  assert.equal((await payments.charge('key-1', 'order-1', 500)).status, 'failed', 'the old key keeps its old answer');
  await assert.rejects(payments.charge('key-2', 'order-1', 501), { status: 422 });
});

test('a lost answer: the card was charged, recovery books it exactly once', options, async (t) => {
  const { payments, store, bank: b } = await start(t, bank((_k, call, real) => (call === 1 ? 'unknown' : real)));
  const open = await payments.charge('key-1', 'order-1', 700);
  assert.equal(open.status, 'processing');
  await sleep(80);
  await Promise.all([payments.recover(), payments.recover(), payments.recover()]);
  assert.equal((await store.get(open.id))!.status, 'succeeded');
  assert.equal(b.total(), 700);
  assert.equal((await store.audit()).accounts.provider_receivable, 700);
});

test('request, recovery and webhook report the same result at once: one booking', options, async (t) => {
  const { payments, store } = await start(t, bank(() => 'unknown'));
  const { id } = await payments.charge('key-1', 'order-1', 700);
  const applied = await Promise.all(Array.from({ length: 10 }, () => store.settle(id, { ok: true, ref: 'r' })));
  assert.equal(applied.filter(Boolean).length, 1);
  assert.equal(await store.settle(id, { ok: false, reason: 'late' }), false, 'a success never turns into a failure');
  assert.equal((await store.audit()).accounts.provider_receivable, 700);
});

test('parallel partial refunds never exceed the payment', options, async (t) => {
  const { payments, store, bank: b } = await start(t);
  const { id } = await payments.charge('key-1', 'order-1', 1000);
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => payments.refund(`refund-${i}`, id, 300)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  const again = await payments.refund('refund-same', id, 100);
  assert.equal((await payments.refund('refund-same', id, 100)).id, again.id);
  assert.equal(b.total(), 0);
  const audit = await store.audit();
  assert.deepEqual([audit.refunds, audit.sum, Number(audit.accounts.provider_receivable)], [4, 0, 0]);
  await assert.rejects(payments.refund('refund-none', randomUUID(), 1), { status: 404 });
});

test('the database itself refuses unbalanced and changed bookings', options, async (t) => {
  const { payments, db } = await start(t);
  const { id } = await payments.charge('key-1', 'order-1', 1000);
  await assert.rejects(db.query('UPDATE ledger_entries SET cents = 1'), /append-only/);
  await assert.rejects(db.query('DELETE FROM ledger_entries'), /append-only/);
  await assert.rejects(db.query(`INSERT INTO ledger_entries VALUES ($1, 'extra', 5)`, [id]), /add up to zero/);
});

test('eight instances starting at once all create the schema', options, async (t) => {
  const url = await freshSchema(t);
  const all = await Promise.all(Array.from({ length: 8 }, () => connect(url, SCHEMA, 2)));
  await Promise.all(all.map((db) => db.close()));
});
