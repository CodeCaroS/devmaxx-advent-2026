import { drain, loop } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const store = createStore(db, { holdMs: Number(env.HOLD_MINUTES ?? 15) * 60_000 });
const port = Number(env.PORT ?? 3000);
const server = createApp(store).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Booking on port ${port}`));
// Every instance does both. The database makes sure that nothing happens twice.
const chores = [loop('Expiry', 2000, () => store.expire()), loop('Calendar', 3600_000, () => store.extendCalendar())];

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([...chores.map((c) => c.stop()), drain(server, 5000)]);
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
