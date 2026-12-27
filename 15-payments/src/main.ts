import { drain, loop } from './http.ts';
import { createPayments } from './payments.ts';
import { connect } from './pg.ts';
import { createProviderClient } from './provider-client.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const timeoutMs = Number(env.PROVIDER_TIMEOUT_MS ?? 5000);
const webhookSecret = env.WEBHOOK_SECRET;
if (!webhookSecret) throw new Error('WEBHOOK_SECRET is required');

const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
// Recovery must not touch an operation whose first request may still be running.
const store = createStore(db, timeoutMs * 2);
const payments = createPayments(store, createProviderClient(env.PROVIDER_URL ?? 'http://localhost:4000', timeoutMs));
const recovery = loop('Recovery', 500, () => payments.recover());
const port = Number(env.PORT ?? 3000);
const server = createApp({ store, payments, webhookSecret }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Payments on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([drain(server, 6000), recovery.stop()]);
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
