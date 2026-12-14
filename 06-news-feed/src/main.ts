import { connectDatabase } from './db.ts';
import { createFeed } from './feed.ts';
import { connectRedisCache } from './redis-store.ts';
import { createApp, drain } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';

const db = await connectDatabase(process.env.DATABASE_URL ?? 'postgres://feed:feed@localhost:5432/feed', Number(process.env.CELEBRITY_THRESHOLD ?? 1000));
const { cache, client } = connectRedisCache(process.env.REDIS_URL ?? 'redis://localhost:6379', Number(process.env.REDIS_TIMEOUT_MS ?? 200));
const feed = createFeed({
  db,
  cache,
  timelineCap: Number(process.env.TIMELINE_CAP ?? 800),
  batchSize: Number(process.env.FANOUT_BATCH ?? 500),
});

// Every replica also runs a worker. Several workers are normal: SKIP LOCKED hands each job to one of them.
let stopping = false;
let wake = () => {};
const worker = (async () => {
  while (!stopping) {
    try {
      if (await feed.work()) continue; // more may be waiting
    } catch (error) {
      console.error('Fan-out batch failed, will be retried:', (error as Error).message);
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(resolve, Number(process.env.POLL_MS ?? 200)).unref();
    });
  }
})();

const server = createApp(feed, { backlog: () => db.backlog(), wake: () => wake() }).listen(port, host, () => console.log(`News feed on port ${port}`));

async function shutdown() {
  if (stopping) return;
  stopping = true;
  wake();
  await drain(server, 3000);
  await Promise.race([worker, new Promise((resolve) => setTimeout(resolve, 3000))]); // a batch in progress is repeated by another worker if cut
  client.destroy();
  await db.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
