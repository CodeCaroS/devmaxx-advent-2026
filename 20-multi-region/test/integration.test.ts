import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Region } from '../src/decide.ts';
import { loop } from '../src/http.ts';
import { createOrders } from '../src/orders.ts';
import { createPools } from '../src/pools.ts';
import { createRegion } from '../src/region.ts';

// Needs both regions and the witness: `docker compose --profile test run --rm --build test`
// The databases are real and really change roles. An outage is played by stopping the control of a region.
const options = { skip: !process.env.WITNESS_URL, timeout: 170_000 };

async function until(what: string, check: () => Promise<unknown> | unknown, ms = 60_000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    if (await Promise.resolve().then(check).catch(() => false)) return;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
  }
}

test('outage, takeover, return as a copy, planned way back', options, async (t) => {
  const pools = createPools(process.env);
  const log: string[] = [];
  const start = (region: Region) => {
    const control = createRegion(region, pools, 3000, (text) => log.push(text));
    return { control, orders: createOrders(region, pools, control), run: loop(region, 200, () => control.tick()) };
  };
  const count = async (region: Region) => (await pools[region].query('SELECT count(*)::int AS n FROM orders')).rows[0].n as number;
  const inCharge = (r: { control: ReturnType<typeof createRegion> }) => r.control.writer()?.region;

  let eu = start('eu');
  await until('eu in charge', () => inCharge(eu) === 'eu');
  const us = start('us');
  t.after(async () => {
    await Promise.all([eu.run.stop(), us.run.stop()]);
    await pools.end();
  });
  await until('us knows it', () => inCharge(us) === 'eu');

  const before = await count('eu');
  for (let i = 0; i < 20; i++) await (i % 2 ? eu : us).orders.create(randomUUID(), 'book'); // either region takes orders
  await until('replicated', async () => (await count('us')) === before + 20);

  // Region eu goes silent.
  await eu.run.stop();
  const silent = Date.now();
  await until('us in charge', () => inCharge(us) === 'us', 15_000);
  assert.ok(Date.now() - silent > 2000, 'not before the lease has run out');
  assert.equal(eu.control.writer(), null, 'the old region has stopped by itself');
  await assert.rejects(eu.orders.create(randomUUID(), 'too late'), { status: 503 });
  const id = randomUUID();
  await until('us writes', () => us.orders.create(id, 'from us'), 10_000);
  await us.orders.create(id, 'from us'); // sent twice, stored once
  assert.equal(await count('us'), before + 21);

  // The old primary notices, starts again as a copy and gets the new order.
  await until('eu is a copy again', async () => (await eu.control.role()) === 'copy' && (await count('eu')) === before + 21);

  // A handover to a region whose control is not running: us calls it off and goes on.
  await pools.witness.query(`UPDATE lease SET wanted = 'eu'`);
  await until('us has stopped writing', () => us.control.writer() === null);
  await until('us goes on', () => inCharge(us) === 'us', 20_000);
  assert.equal((await us.control.readLease()).wanted, null);

  // Planned way back while orders keep coming: nothing may be missing.
  eu = start('eu');
  let sending = true;
  let confirmed = 0;
  const shop = (async () => {
    while (sending) {
      const next = randomUUID();
      while (!(await us.orders.create(next, 'during handover').then(() => true, () => false))) await sleep(50);
      confirmed++;
      await sleep(5);
    }
  })();
  await sleep(500);
  await pools.witness.query(`UPDATE lease SET wanted = 'eu'`);
  await until('eu in charge again', () => inCharge(us) === 'eu', 30_000);
  await sleep(1500);
  sending = false;
  await shop;
  assert.equal(await count('eu'), before + 21 + confirmed);
  assert.equal(log.filter((l) => l.includes('takes over')).length, 2);
  await until('us is a copy again', async () => (await us.control.role()) === 'copy' && (await count('us')) === before + 21 + confirmed);
});
