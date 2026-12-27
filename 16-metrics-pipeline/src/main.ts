import { connectBuffer } from './buffer.ts';
import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA, 5);
const buffer = await connectBuffer(env.REDIS_URL ?? 'redis://localhost:6379');
const port = Number(env.PORT ?? 3000);
const server = createApp({ buffer, store: createStore(db), maxBacklog: Number(env.MAX_BACKLOG ?? 200_000) }).listen(port, env.HOST ?? '127.0.0.1', () =>
  console.log(`Metrics API on port ${port}`),
);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 5000);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
