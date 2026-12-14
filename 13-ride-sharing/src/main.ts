import { connectDatabase } from './db.ts';
import { createMatcher } from './matcher.ts';
import { connectRedis } from './redis-geo.ts';
import { createApp, drain } from './server.ts';

const env = process.env;
const port = Number(env.PORT ?? 3000);
const staleMs = Number(env.STALE_MS ?? 15_000);
const cellDeg = Number(env.CELL_DEG ?? 1);
// A cell must divide the globe evenly, or the columns at the 180th meridian would not line up.
if (!(cellDeg > 0 && cellDeg <= 360 && 360 % cellDeg === 0)) throw new Error('CELL_DEG must divide 360');

const rides = await connectDatabase(env.DATABASE_URL ?? 'postgres://ride:ride@localhost:5432/ride');
const { geo, claims } = connectRedis(env.REDIS_URL ?? 'redis://localhost:6379', { cellDeg, staleMs, timeoutMs: Number(env.REDIS_TIMEOUT_MS ?? 250) });
const matcher = createMatcher({
  rides,
  geo,
  claims,
  config: {
    radiiM: [500, 1000, 2000, 5000],
    offerMs: Number(env.OFFER_MS ?? 15_000),
    retryMs: 1000,
    leaseMs: Number(env.LEASE_MS ?? 5000),
    requestTtlMs: Number(env.REQUEST_TTL_MS ?? 120_000),
    candidates: 10,
  },
});

const guarded = (name: string, job: () => Promise<unknown>) => () => job().catch((e) => console.error(`${name} failed:`, e.message));
const tick = guarded('Matching', () => matcher.tick());
const timers = [
  setInterval(tick, Number(env.TICK_MS ?? 500)),
  setInterval(guarded('Sweep', () => geo.sweep()), 2000),
  setInterval(guarded('Purge', () => rides.purge(Number(env.RIDE_RETENTION_DAYS ?? 30))), 3600_000),
];

const server = createApp({ rides, geo, claims, kick: tick, stats: () => matcher.stats }).listen(port, env.HOST ?? '127.0.0.1', () =>
  console.log(`Ride sharing on port ${port}`),
);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  timers.forEach(clearInterval);
  await drain(server, 3000);
  process.exit(0); // open rides stay in Postgres; another replica takes them after the lease
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
