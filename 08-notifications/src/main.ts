import { utimesSync, writeFileSync } from 'node:fs';
import { createApiDb, createPool, migrate } from './db.ts';
import { createProvider } from './provider-client.ts';
import { createQueue } from './queue.ts';
import { createApp, drain } from './server.ts';
import { createWorker } from './worker.ts';

const role = process.argv[2];
const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://push:push@localhost:5432/push');
// The official image answers pg_isready on a temporary server during its first start, then restarts it.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate(pool);
    break;
  } catch (error) {
    if (attempt >= 30) throw error;
    console.error('Database not ready:', (error as Error).message);
    await sleep(1000);
  }
}

if (role === 'api') {
  const port = env('PORT', 3000);
  const server = createApp(createApiDb(pool), { urgentTtlMs: env('URGENT_TTL_MS', 15 * 60_000), marketingTtlMs: env('MARKETING_TTL_MS', 24 * 3600_000) }).listen(
    port,
    process.env.HOST ?? '127.0.0.1',
    () => console.log(`API on port ${port}`),
  );
  const stop = async () => {
    await drain(server, 3000);
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else if (role === 'worker') {
  const leaseMs = env('LEASE_MS', 30_000);
  const providerTimeoutMs = env('PROVIDER_TIMEOUT_MS', 5000);
  if (providerTimeoutMs >= leaseMs) throw new Error('PROVIDER_TIMEOUT_MS must be shorter than LEASE_MS');
  const queue = createQueue(pool, { perSecond: env('GLOBAL_RATE_PER_SEC', 200), burst: env('GLOBAL_BURST', 50) });
  const worker = createWorker({
    queue,
    provider: createProvider(process.env.PROVIDER_URL ?? 'http://localhost:4000', providerTimeoutMs),
    now: Date.now,
    random: Math.random,
    config: {
      concurrency: env('CONCURRENCY', 16),
      leaseMs,
      maxAttempts: env('MAX_ATTEMPTS', 6),
      backoffBaseMs: env('BACKOFF_BASE_MS', 1000),
      backoffCapMs: env('BACKOFF_CAP_MS', 5 * 60_000),
      marketingFloor: env('MARKETING_FLOOR', 1),
      urgentReserve: env('URGENT_RESERVE', 20),
    },
  });
  let stopping = false;
  const heartbeat = process.env.HEARTBEAT_FILE ?? '/tmp/heartbeat';
  writeFileSync(heartbeat, '');
  const beat = () => utimesSync(heartbeat, new Date(), new Date());
  const idleMs = env('POLL_MS', 100);

  async function loop(step: () => Promise<number>, name: string) {
    while (!stopping) {
      try {
        beat();
        if ((await step()) === 0) await sleep(idleMs * (0.5 + Math.random()));
      } catch (error) {
        console.error(`${name} failed:`, (error as Error).message);
        await sleep(1000);
      }
    }
  }
  const loops = [loop(() => worker.tick(), 'Claim loop'), loop(() => queue.fanOut(Date.now(), env('FANOUT_BATCH', 500)), 'Fan-out loop')];
  console.log('Worker started');
  const stop = async () => {
    stopping = true;
    await Promise.all(loops);
    await worker.idle(); // running provider calls finish, so their result is recorded
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  console.error('Usage: node src/main.ts api|worker');
  process.exit(1);
}
