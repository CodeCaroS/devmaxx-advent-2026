import { hostname } from 'node:os';
import { connectBuffer } from './buffer.ts';
import { loop } from './http.ts';
import { connect } from './pg.ts';
import { createStore, SCHEMA } from './store.ts';
import { createWriter } from './writer.ts';

const db = await connect(process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA, 3);
const buffer = await connectBuffer(process.env.REDIS_URL ?? 'redis://localhost:6379');
const store = createStore(db);
const loops = [
  loop('Writer', 500, createWriter(buffer, store, `${hostname()}-${process.pid}`)),
  loop('Retention', 3600_000, async () => void (await store.retain(Date.now()))),
];
console.log('Writer started');

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // A database that is down must not hold up the exit: what is not confirmed stays in the buffer.
  await Promise.race([Promise.all(loops.map((l) => l.stop())), new Promise((resolve) => setTimeout(resolve, 12_000))]);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
