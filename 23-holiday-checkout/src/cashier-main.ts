import { createCashier } from './cashier.ts';
import { loop } from './http.ts';
import { createPayments } from './payments.ts';
import { connect } from './pg.ts';
import { createShop, SCHEMA } from './shop.ts';

const env = process.env;
const timeoutMs = Number(env.PROVIDER_TIMEOUT_MS ?? 2000);
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const cashier = createCashier(createShop(db), createPayments(env.PROVIDER_URL ?? 'http://localhost:4000', timeoutMs), {
  concurrency: Number(env.CONCURRENCY ?? 40),
  holdMs: Number(env.HOLD_MINUTES ?? 30) * 60_000,
  timeoutMs,
});
let open = false;
const working = loop('Collecting', 100, () => {
  if (open !== cashier.breaker.open) console.log((open = cashier.breaker.open) ? 'Provider too slow or down, pausing' : 'Provider is back');
  return cashier.step();
});
cashier.onFree(working.kick);
const expiring = loop('Expiring', 1000, () => cashier.expire());
console.log('Cashier started');

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([working.stop(), expiring.stop()]);
  await cashier.idle();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
