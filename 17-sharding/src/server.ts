import { bucketOfOrder, BUCKETS } from './buckets.ts';
import { createApi, HttpError, need } from './http.ts';
import type { Orders } from './orders.ts';

const CUSTOMER = /^[\w-]{1,64}$/;
const ORDER = '(\\d{1,3}-[0-9a-f-]{36})';

export function createApp(orders: Orders) {
  const limitOf = (query: URLSearchParams) => {
    const limit = Number(query.get('limit') ?? 20);
    need(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'limit must be 1 to 100');
    return limit;
  };
  const orderId = (id: string) => {
    if (bucketOfOrder(id) >= BUCKETS) throw new HttpError(404, 'No such order');
    return id;
  };
  const found = <T>(value: T | null) => {
    if (!value) throw new HttpError(404, 'No such order');
    return { body: value };
  };
  return createApi([
    ['GET', /^\/health$/, async () => (await orders.refresh(), { body: { ok: true } })],
    ['GET', /^\/shards$/, async () => ({ body: await orders.distribution() })],
    ['POST', /^\/orders$/, async ({ body }) => {
      const { customerId, totalCents } = await body();
      need(typeof customerId === 'string' && CUSTOMER.test(customerId), 'customerId required');
      need(Number.isInteger(totalCents) && (totalCents as number) > 0 && (totalCents as number) < 1e8, 'totalCents must be a positive whole number');
      return { status: 201, body: await orders.create(customerId, totalCents as number) };
    }],
    ['GET', /^\/orders$/, async ({ query }) => ({ body: await orders.recent(limitOf(query)) })],
    ['GET', new RegExp(`^/orders/${ORDER}$`), async ({ params }) => found(await orders.get(orderId(params[0])))],
    ['POST', new RegExp(`^/orders/${ORDER}/status$`), async ({ params, body }) => {
      const { status } = await body();
      need(typeof status === 'string' && ['open', 'packed', 'shipped', 'delivered'].includes(status), 'status must be open, packed, shipped or delivered');
      return found(await orders.setStatus(orderId(params[0]), status));
    }],
    ['GET', /^\/customers\/([\w-]{1,64})\/orders$/, async ({ params, query }) => ({ body: await orders.byCustomer(params[0], limitOf(query)) })],
  ]);
}
