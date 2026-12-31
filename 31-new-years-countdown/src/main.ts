import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const secret = env.CARD_SECRET ?? '';
if (secret.length < 32) throw new Error('CARD_SECRET must have at least 32 characters');
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const port = Number(env.PORT ?? 3000);
const server = createApp(createStore(db), { secret, trial: env.TRIAL === '1' });
// At midnight thousands of connections arrive within a second. Node would let 511 of them queue.
server.listen({ port, host: env.HOST ?? '127.0.0.1', backlog: 4096 }, () => console.log(`Greetings on port ${port}`));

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
