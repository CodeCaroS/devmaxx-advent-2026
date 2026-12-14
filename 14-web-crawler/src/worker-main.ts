import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBodyStore } from './bodies.ts';
import { loadConfig } from './config.ts';
import { fetchUrl } from './fetch.ts';
import { connectFrontier } from './frontier.ts';
import { normalizeUrl, originOf } from './normalize.ts';
import { createGuard, systemResolver } from './ssrf.ts';
import { inScope, workLoop } from './worker.ts';

const config = loadConfig();
const frontier = await connectFrontier(config.databaseUrl, { leaseS: config.leaseS, pageBudget: config.pageBudget });
const deps = { config, frontier, bodies: createBodyStore(config.bodyDir), fetch: fetchUrl, resolve: systemResolver, guard: createGuard(config.allowCidrs), now: Date.now };
const owner = `${process.env.HOSTNAME ?? 'worker'}-${randomUUID().slice(0, 8)}`;

const seeds = config.seeds.flatMap((s) => normalizeUrl(s, undefined, config.maxUrlLength) ?? []).filter((url) => inScope(url, config));
await frontier.enqueue(seeds.map((url) => ({ url, origin: originOf(url), depth: 0, redirects: 0 })));

let stopping = false;
const loops = Array.from({ length: config.concurrency }, () => workLoop(owner, deps, () => stopping));

const health = createServer((_req, res) => {
  frontier.pool.query('SELECT 1').then(() => res.writeHead(200).end('ok'), () => res.writeHead(503).end('database down'));
}).listen(Number(process.env.PORT ?? 3001), process.env.HOST ?? '127.0.0.1');

async function shutdown() {
  if (stopping) return;
  stopping = true; // running requests finish (at most fetchTimeoutMs), nothing new is claimed
  health.close();
  await Promise.race([Promise.all(loops), sleep(config.fetchTimeoutMs + 3000)]);
  await frontier.close().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
console.log(`Worker ${owner}: ${config.concurrency} parallel hosts, ${seeds.length} seeds`);
