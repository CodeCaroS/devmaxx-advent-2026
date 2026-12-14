import { createHub } from './chat.ts';
import { connectDatabase } from './db.ts';
import { connectRedisBus } from './redis-bus.ts';
import { createApp } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const reconcileMs = Number(process.env.RECONCILE_MS ?? 2000); // with Redis up: only repairs lost publishes
const fallbackMs = Number(process.env.FALLBACK_MS ?? 250); // with Redis down: this is the delivery delay
const secret = process.env.TOKEN_SECRET ?? 'local-dev-secret';
if (secret === 'local-dev-secret') console.warn('TOKEN_SECRET not set: using the public development secret');

const store = await connectDatabase(process.env.DATABASE_URL ?? 'postgres://chat:chat@localhost:5432/chat');
let reconcileNow = () => {};
const { bus, close: closeRedis } = connectRedisBus(process.env.REDIS_URL ?? 'redis://localhost:6379', () => reconcileNow());
const hub = createHub({ store, bus });
const app = createApp({
  hub,
  store,
  secret,
  origins: (process.env.ALLOWED_ORIGINS ?? 'http://localhost:8080').split(',').map((s) => s.trim()),
  devTokens: process.env.DEV_TOKENS === '1',
  maxPayload: Number(process.env.MAX_PAYLOAD ?? 16 * 1024),
});

let stopping = false;
let reconcileTimer: NodeJS.Timeout;
const reconcile = () => hub.reconcile().catch((error) => console.error('Reconcile failed:', error.message));
reconcileNow = () => void reconcile();
const loop = async () => {
  if (stopping) return;
  await reconcile();
  reconcileTimer = setTimeout(loop, bus.up() ? reconcileMs : fallbackMs);
};
void loop();
const heartbeat = setInterval(app.heartbeat, Number(process.env.HEARTBEAT_MS ?? 15_000));

app.server.listen(port, host, () => console.log(`Chat on port ${port}`));

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(reconcileTimer);
  clearInterval(heartbeat);
  // Clients reconnect to another replica and catch up from their last seq, so nothing needs to be flushed here.
  app.closeSockets();
  app.server.close();
  setTimeout(() => process.exit(0), 500).unref();
  await hub.pending().catch(() => {});
  await closeRedis();
  await store.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
