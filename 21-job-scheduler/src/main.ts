import { HANDLERS_SCHEMA } from './handlers.ts';
import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createQueue, SCHEMA } from './queue.ts';
import { createApp } from './server.ts';

const env = process.env;
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA + HANDLERS_SCHEMA);
const port = Number(env.PORT ?? 3000);
const server = createApp(createQueue(db)).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Scheduler API on port ${port}`));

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
