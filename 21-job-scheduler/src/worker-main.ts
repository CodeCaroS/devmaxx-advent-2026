import { hostname } from 'node:os';
import { createHandlers, HANDLERS_SCHEMA } from './handlers.ts';
import { loop } from './http.ts';
import { connect } from './pg.ts';
import { createQueue, SCHEMA } from './queue.ts';
import { createWorker } from './worker.ts';

const env = process.env;
const leaseMs = Number(env.LEASE_MS ?? 30_000);
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA + HANDLERS_SCHEMA);
const queue = createQueue(db);
const worker = createWorker(queue, createHandlers(db), { name: `${hostname()}-${process.pid}`, concurrency: Number(env.CONCURRENCY ?? 20), leaseMs });

const claiming = loop('Claiming', 200, () => worker.claim());
worker.whenFree(claiming.kick);
const chores = [
  loop('Planning', 500, async () => (await queue.plan()) === 100),
  loop('Rescue', 1000, async () => (await queue.rescue()) === 1000),
  loop('Purge', 3600_000, () => queue.purge(Number(env.KEEP_DAYS ?? 7))),
];
const heartbeat = loop('Heartbeat', leaseMs / 3, () => worker.heartbeat());
console.log('Worker started');

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([claiming.stop(), ...chores.map((c) => c.stop())]);
  await worker.idle(); // the heartbeat goes on until the last job is finished
  await heartbeat.stop();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
