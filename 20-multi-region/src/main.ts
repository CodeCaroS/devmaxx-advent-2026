import { drain, loop } from './http.ts';
import { createOrders } from './orders.ts';
import { createPools } from './pools.ts';
import { createRegion } from './region.ts';
import { createApp } from './server.ts';

const env = process.env;
const region = env.REGION;
if (region !== 'eu' && region !== 'us') throw new Error('REGION must be eu or us');
const pools = createPools(env);
const control = createRegion(region, pools, Number(env.LEASE_MS ?? 5000));
const watch = loop('Region control', 500, () => control.tick());
const port = Number(env.PORT ?? 3000);
const server = createApp({ region, control, orders: createOrders(region, pools, control) }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Region ${region} on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([drain(server, 5000), watch.stop()]);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
