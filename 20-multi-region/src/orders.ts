import type { Region } from './decide.ts';
import { HttpError } from './http.ts';
import type { Pools } from './pools.ts';
import type { RegionControl } from './region.ts';

export function createOrders(region: Region, pools: Pools, control: Pick<RegionControl, 'writer'>) {
  return {
    /** The client picks the id, so it can send the order again after any error without ordering twice. */
    async create(id: string, item: string) {
      const writer = control.writer();
      if (!writer) throw new HttpError(503, 'No region is in charge right now, try again');
      try {
        await pools[writer.region].query('INSERT INTO orders (id, item, region, epoch) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING', [id, item, writer.region, writer.epoch]);
      } catch (error) {
        console.error('Write failed:', (error as Error).message);
        throw new HttpError(503, 'The region in charge does not answer, try again');
      }
      // Checked again after the commit: if the lease ran out meanwhile, the other region may have taken over
      // without this order. Then "saved" would be a lie.
      const now = control.writer();
      if (now?.epoch !== writer.epoch) throw new HttpError(503, 'The region in charge has changed, try again');
      return { id, item, region: writer.region, epoch: writer.epoch };
    },
    /** From the copy next door: fast, possibly a moment old. */
    async get(id: string) {
      const { rows } = await pools[region].query('SELECT id, item, region, epoch, created_at AS "createdAt" FROM orders WHERE id = $1', [id]);
      return rows[0] ?? null;
    },
  };
}
export type Orders = ReturnType<typeof createOrders>;
