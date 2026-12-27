import type { Region } from './decide.ts';
import { createApi, HttpError, need } from './http.ts';
import type { Orders } from './orders.ts';
import type { RegionControl } from './region.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createApp({ region, orders, control }: { region: Region; orders: Orders; control: RegionControl }) {
  return createApi([
    ['GET', /^\/health$/, async () => ({ body: { ok: true, region } })],
    ['GET', /^\/status$/, async () => {
      const [lease, role] = await Promise.all([control.readLease(), control.role()]);
      const lagBytes = role === 'copy' ? await control.lagBytes().catch(() => null) : 0;
      return { body: { answeredBy: region, inCharge: lease.holder, epoch: lease.epoch, handoverTo: lease.wanted, localDatabase: role, lagBytes } };
    }],
    ['POST', /^\/orders$/, async ({ body }) => {
      const { id, item } = await body();
      need(typeof id === 'string' && UUID.test(id), 'id must be a UUID picked by the client');
      need(typeof item === 'string' && item.length >= 1 && item.length <= 100 && !item.includes('\0'), 'item required');
      return { status: 201, body: await orders.create(id, item) };
    }],
    ['GET', /^\/orders\/([0-9a-f-]{36})$/, async ({ params }) => {
      need(UUID.test(params[0]), 'Invalid id');
      const order = await orders.get(params[0]);
      if (!order) throw new HttpError(404, 'No such order (or not here yet)');
      return { body: { ...order, answeredBy: region } };
    }],
  ]);
}
