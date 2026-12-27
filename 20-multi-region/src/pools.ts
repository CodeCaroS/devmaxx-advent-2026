import pg from 'pg';
import type { Region } from './decide.ts';

export type Pools = Record<Region | 'witness', pg.Pool>;

export function createPools(env: NodeJS.ProcessEnv): Pools & { end(): Promise<void> } {
  const pool = (url: string | undefined, name: string) => {
    if (!url) throw new Error(`${name} is required`);
    // Short limits: a dead region must be noticed, not waited for.
    const p = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 1000, query_timeout: 2000, keepAlive: true });
    p.on('error', () => {}); // idle connections of a region that went away
    return p;
  };
  const pools = { eu: pool(env.EU_URL, 'EU_URL'), us: pool(env.US_URL, 'US_URL'), witness: pool(env.WITNESS_URL, 'WITNESS_URL') };
  return { ...pools, end: async () => void (await Promise.all(Object.values(pools).map((p) => p.end()))) };
}
