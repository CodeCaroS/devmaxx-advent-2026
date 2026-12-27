import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const url = env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app';
const writing = await connect(url, SCHEMA, 8);
const reading = await connect(url, 'SELECT 1', 3);
const port = Number(env.PORT ?? 3000);
const server = createApp(createStore(writing, reading)).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Tracking on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 5000);
  await Promise.all([writing.close(), reading.close()]);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
