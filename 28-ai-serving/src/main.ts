import { drain } from './http.ts';
import { createPool } from './pool.ts';
import { createApp } from './server.ts';

const env = process.env;
const pool = createPool((env.GPUS ?? 'http://localhost:4000').split(','));
await pool.ready;
const port = Number(env.PORT ?? 3000);
const server = createApp(pool, { perPerson: Number(env.PER_PERSON ?? 2) }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Assistant on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 25_000); // answers take a while, and people are reading them
  pool.stop();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
