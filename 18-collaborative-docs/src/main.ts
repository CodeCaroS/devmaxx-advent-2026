import { drain } from './http.ts';
import { listen } from './listen.ts';
import { connect } from './pg.ts';
import { createRooms } from './rooms.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const url = env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app';
const db = await connect(url, SCHEMA);
const store = createStore(db);
const rooms = createRooms(store);
const log = (error: Error) => console.error('Catching up failed:', error.message);
const listener = listen(url, 'docs', (doc) => rooms.changed(doc).catch(log), () => rooms.refreshAll().catch(log));
await listener.first;
const { server, closeSockets } = createApp({
  rooms,
  health: async () => {
    await store.ping();
    if (!listener.connected()) throw new Error('No notifications');
  },
});
const port = Number(env.PORT ?? 3000);
server.listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Docs on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  closeSockets();
  await drain(server, 3000);
  await listener.stop();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
