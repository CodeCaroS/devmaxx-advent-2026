import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createShop, SCHEMA } from './shop.ts';

const env = process.env;
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const port = Number(env.PORT ?? 3000);
const server = createApp(createShop(db), { maxWaiting: Number(env.MAX_WAITING ?? 300) }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Checkout on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 5000);
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
