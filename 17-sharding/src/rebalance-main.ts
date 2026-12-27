// Usage: node src/rebalance-main.ts s0,s1,s2,s3   (all shards that shall hold data from now on)
import { connectCluster, parseShards } from './cluster.ts';
import { rebalance } from './rebalance.ts';

const active = process.argv[2]?.split(',');
if (!active) throw new Error('Name the active shards, for example s0,s1,s2,s3');
const cluster = await connectCluster(process.env.DATABASE_URL!, parseShards(process.env.SHARDS!), (process.env.ACTIVE ?? active.join()).split(','), 3);
const frozen: number[] = [];
const started = Date.now();
await rebalance(cluster, active, ({ bucket, source, target }, ms) => {
  frozen.push(ms);
  console.log(`Bucket ${bucket}: ${source} -> ${target}, writes paused ${ms.toFixed(0)} ms`);
});
frozen.sort((a, b) => a - b);
console.log(frozen.length ? `${frozen.length} buckets in ${((Date.now() - started) / 1000).toFixed(1)} s, pause per bucket p50 ${frozen[frozen.length >> 1].toFixed(0)} ms, longest ${frozen.at(-1)!.toFixed(0)} ms` : 'Nothing to move');
await cluster.close();
