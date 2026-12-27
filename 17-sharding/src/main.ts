import { connectCluster, parseShards } from './cluster.ts';
import { drain } from './http.ts';
import { createOrders } from './orders.ts';
import { createApp } from './server.ts';

const env = process.env;
if (!env.SHARDS) throw new Error('SHARDS is required, for example s0=postgres://...,s1=postgres://...');
const urls = parseShards(env.SHARDS);
const cluster = await connectCluster(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', urls, env.ACTIVE?.split(',') ?? [...urls.keys()]);
const orders = createOrders(cluster);
await orders.refresh();
const port = Number(env.PORT ?? 3000);
const server = createApp(orders).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Orders on port ${port}, ${urls.size} shards`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 5000);
  await cluster.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
