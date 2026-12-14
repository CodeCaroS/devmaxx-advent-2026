import { connectDatabase } from './db.ts';
import { createFakePayment } from './payment.ts';
import { connectRedisStore } from './redis-store.ts';
import { createApp, drain } from './server.ts';
import { createShop } from './shop.ts';
import { createWaitingRoom } from './waiting-room.ts';

const env = process.env;
const num = (name: string, fallback: number) => (env[name] === undefined ? fallback : Number(env[name]));
const port = num('PORT', 3000);
const secret = env.SECRET ?? 'local-trial-secret-change-me'; // same value on every replica
if (secret === 'local-trial-secret-change-me' && env.NODE_ENV === 'production') throw new Error('Set SECRET');

// Every replica must see the same start time, so it comes from the configuration, never from the process start.
const saleStart = Date.parse(env.SALE_START ?? '2000-01-01T00:00:00Z');
if (Number.isNaN(saleStart)) throw new Error('SALE_START is not a date');
const seatCount = num('SEAT_COUNT', 300);
const maxSeats = num('MAX_SEATS', 4);
const holdMs = num('HOLD_MS', 5 * 60_000);
const payExtendMs = num('PAY_EXTEND_MS', 60_000);

const database = await connectDatabase(env.DATABASE_URL ?? 'postgres://tickets:tickets@localhost:5432/tickets', { seatCount, priceCents: num('PRICE_CENTS', 4900) });
const { store, client } = connectRedisStore(env.REDIS_URL ?? 'redis://localhost:6379');

const room = createWaitingRoom({
  store, secret, clock: Date.now, random: Math.random, saleStart,
  ratePerSec: num('ADMIT_PER_SEC', 50),
  maxActive: num('MAX_ACTIVE', 200),
  sessionMs: num('SESSION_MS', 10 * 60_000),
  staleMs: num('STALE_MS', 30_000),
  ticketMs: 6 * 3600_000,
});
const shop = createShop({
  db: database.db, payment: createFakePayment(database.ledgerQuery, num('PAYMENT_MS', 300)), clock: Date.now,
  saleStart, seatCount, maxSeats, holdMs, payExtendMs, payTimeoutMs: num('PAY_TIMEOUT_MS', 5000), mapTtlMs: num('MAP_TTL_MS', 1000),
});

const server = createApp({
  room, shop, clock: Date.now, ping: database.ping, summary: database.summary,
  info: { name: 'Konzert', saleStart, seatCount, maxSeats, holdMs },
}).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Ticket sale on port ${port}, sale starts ${new Date(saleStart).toISOString()}`));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await drain(server, 8000); // a purchase in flight (payment 5 s at most) finishes
  client.destroy();
  await database.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
