import { drain } from './http.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const port = Number(env.PORT ?? 3000);
const server = createApp(createStore(db, env.BLOB_DIR ?? './blobs')).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`File sync on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 3000); // waiting devices are cut off and simply ask again
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
