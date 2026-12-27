import { connectDatabase } from './db.ts';
import { createLinks } from './links.ts';
import { connectRedisStore } from './redis-store.ts';
import { createApp, drain } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const baseUrl = (process.env.BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, '');

const db = await connectDatabase(process.env.DATABASE_URL ?? 'postgres://short:short@localhost:5432/short');
const { store } = connectRedisStore(process.env.REDIS_URL ?? 'redis://localhost:6379');
const links = createLinks({ db, cache: store, linkTtlMs: 24 * 3600 * 1000, missTtlMs: 30 * 1000 });

// Clicks reach the database once a second in one statement, not once per click.
const flush = () => links.flush().catch((error) => console.error('Click flush failed, kept for the next try:', error.message));
const timer = setInterval(flush, Number(process.env.FLUSH_MS ?? 1000));
setInterval(() => db.pruneBatches().catch(() => {}), 3600 * 1000).unref();

const server = createApp(links, baseUrl, (process.env.OTHER_HOSTS ?? '').split(',').filter(Boolean)).listen(port, host, () => console.log(`Short links on port ${port}`));

// On shutdown, let running requests finish (at most 3 s), then write the clicks still in memory.
// Otherwise a request still waiting for its lookup would count a click after the last flush.
let stopping = false;
async function shutdown() {
  if (stopping) return; // SIGINT after SIGTERM must not start a second flush loop
  stopping = true;
  clearInterval(timer);
  await drain(server, 3000);
  for (let attempt = 0; attempt < 5 && links.pendingClicks() > 0; attempt++) {
    await flush();
    if (links.pendingClicks() > 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`Stopped, ${links.pendingClicks()} clicks not written`);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
