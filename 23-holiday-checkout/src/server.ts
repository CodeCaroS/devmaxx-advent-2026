import { createApi, HttpError, need } from './http.ts';
import type { Shop } from './shop.ts';

/** @param maxWaiting more orders than this at the same time are sent away instead of everybody waiting forever */
export function createApp(shop: Shop, { maxWaiting = 300 } = {}) {
  let waiting = 0;
  return createApi([
    ['GET', /^\/health$/, async () => (await shop.ping(), { body: { ok: true } })],
    ['GET', /^\/products$/, async () => ({ body: { products: await shop.products() }, headers: { 'cache-control': 'max-age=1' } })],
    ['PUT', /^\/admin\/products\/([\w-]{1,40})$/, async ({ params, body }) => {
      const { name, priceCents, stock, addStock } = await body();
      need(typeof name === 'string' && name.length > 0 && name.length <= 100, 'name required');
      const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
      need(whole(priceCents, 1, 10_000_000), 'Invalid priceCents');
      need((stock === undefined || whole(stock, 0, 10_000_000)) && (addStock === undefined || whole(addStock, 0, 10_000_000)), 'Invalid stock or addStock');
      await shop.putProduct({ sku: params[0], name, priceCents, stock, addStock });
      return { status: 204 };
    }],
    ['POST', /^\/orders$/, async ({ headers, body }) => {
      const key = headers['idempotency-key'];
      need(typeof key === 'string' && /^[\w-]{8,80}$/.test(key), 'Idempotency-Key required, 8 to 80 letters or digits');
      const { sku, quantity, card } = await body();
      need(typeof sku === 'string' && sku.length <= 40, 'sku required');
      need(Number.isInteger(quantity) && (quantity as number) >= 1 && (quantity as number) <= 5, 'quantity must be 1 to 5');
      need(typeof card === 'string' && /^tok_\w{1,40}$/.test(card), 'card must be a token of the payment form, never a card number');
      if (waiting >= maxWaiting) return { status: 503, body: { error: 'Very busy, please try again' }, headers: { 'retry-after': '1' } };
      waiting++;
      const placed = await shop.place({ key, sku, quantity: quantity as number, card }).finally(() => waiting--);
      if (placed.result === 'sold-out') throw new HttpError(409, 'Sold out');
      if (placed.result === 'unknown-product') throw new HttpError(404, 'No such product');
      if (placed.result === 'mismatch') throw new HttpError(422, 'This Idempotency-Key belongs to a different order');
      if (!('order' in placed)) throw new Error('unreachable');
      return { status: placed.result === 'created' ? 202 : 200, body: placed.order, headers: { location: `/orders/${placed.order.id}` } };
    }],
    ['GET', /^\/orders\/(\d{1,18})$/, async ({ params }) => {
      const order = await shop.order(params[0]);
      if (!order) throw new HttpError(404, 'No such order');
      return { body: order };
    }],
    ['GET', /^\/stats$/, async () => ({ body: await shop.stats() })],
  ]);
}
