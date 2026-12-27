// Planned change without losing anything: node src/handover.ts us
// Writes pause until the lease has run out and the new region has every byte.
import { setTimeout as sleep } from 'node:timers/promises';
import { createPools } from './pools.ts';
import { createRegion } from './region.ts';

/** Further behind than this, the last bytes would not arrive within the pause. */
const MAX_LAG_BYTES = 16 * 1024 * 1024;

const target = process.argv[2];
if (target !== 'eu' && target !== 'us') throw new Error('Usage: node src/handover.ts eu|us');
const pools = createPools(process.env);
const control = createRegion(target, pools, 0); // only asked, never started

async function handover() {
  const { holder } = await control.readLease();
  if (holder === target) return `Region ${target} is already in charge`;
  // Checked before anybody stops writing.
  const role = await control.role();
  if (role !== 'copy') throw new Error(role === 'down' ? `Database ${target} does not answer` : `Database ${target} is not a copy of ${holder} yet`);
  const lag = await control.lagBytes().catch(() => null);
  if (lag === null) throw new Error(`Database ${holder} does not answer. If it stays that way, region ${target} takes over by itself`);
  if (lag > MAX_LAG_BYTES) throw new Error(`Database ${target} is ${Math.round(lag / 1024 / 1024)} MB behind, try again later`);

  const started = Date.now();
  await pools.witness.query('UPDATE lease SET wanted = $1 WHERE holder <> $1', [target]);
  for (;;) {
    const lease = await control.readLease();
    if (lease.holder === target && (await control.role()) === 'primary') return `Region ${target} is in charge after ${((Date.now() - started) / 1000).toFixed(1)} s`;
    if (lease.holder !== target && !lease.wanted) throw new Error(`Region ${target} could not take over in time, ${lease.holder} stays in charge`);
    await sleep(100);
  }
}

try {
  console.log(await handover());
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
await pools.end();
