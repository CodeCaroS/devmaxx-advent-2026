// Planned change without losing anything: node src/handover.ts us
// Writes pause until the lease has run out and the new region has every byte.
import { setTimeout as sleep } from 'node:timers/promises';
import { createPools } from './pools.ts';

const target = process.argv[2];
if (target !== 'eu' && target !== 'us') throw new Error('Usage: node src/handover.ts eu|us');
const pools = createPools(process.env);
const copy = await pools[target].query('SELECT pg_is_in_recovery() AS copy').catch(() => null);
if (!copy) throw new Error(`Database ${target} does not answer`);
const { rowCount } = await pools.witness.query('UPDATE lease SET wanted = $1 WHERE holder <> $1', [target]);
const started = Date.now();
if (!rowCount) console.log(`Region ${target} is already in charge`);
else {
  for (;;) {
    const { rows } = await pools.witness.query('SELECT holder FROM lease');
    if (rows[0].holder === target && !(await pools[target].query('SELECT pg_is_in_recovery() AS copy')).rows[0].copy) break;
    await sleep(100);
  }
  console.log(`Region ${target} is in charge after ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
await pools.end();
