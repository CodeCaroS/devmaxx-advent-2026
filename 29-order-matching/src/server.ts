import { timingSafeEqual } from 'node:crypto';
import { Refused, type Command } from './engine.ts';
import { Overloaded, type Exchange } from './exchange.ts';
import { createApi, HttpError, need, type Call } from './http.ts';

const SYMBOL = '[A-Z]{1,8}';
const text = (v: unknown, pattern: string): v is string => typeof v === 'string' && new RegExp(`^${pattern}$`).test(v);
const whole = (v: unknown, max: number, min = 1): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
// Together with the largest quantity this stays far below 2^53, so sums in cents are always exact.
const MAX_PRICE = 10_000_000;
const MAX_QUANTITY = 1_000_000;

export function createApp(exchange: Exchange, { adminToken }: { adminToken: string }) {
  const trader = ({ headers }: Call) => {
    const account = headers['x-account'];
    need(text(account, '[\\w-]{1,40}'), 'x-account required');
    return account;
  };
  const admin = ({ headers }: Call) => {
    const [given, wanted] = [Buffer.from(headers.authorization ?? ''), Buffer.from(`Bearer ${adminToken}`)];
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new HttpError(401, 'Only for the exchange itself');
  };
  const run = (command: Command) =>
    exchange.run(command).catch((error) => {
      if (error instanceof Refused) throw new HttpError(error.reason === 'unknown' ? 404 : 409, error.message);
      if (error instanceof Overloaded) throw new HttpError(503, error.message);
      throw error;
    });
  const found = <T>(value: T | null) => {
    if (value === null) throw new HttpError(404, 'Not found');
    return { body: value };
  };

  return createApi([
    ['GET', /^\/health$/, async () => ({ body: { commands: await exchange.read((e) => e.count()) } })],
    ['POST', /^\/orders$/, async (call) => {
      const account = trader(call);
      const { id, symbol, side, quantity, price = null, now = false } = await call.body();
      need(text(id, '[\\w-]{1,40}'), 'id required: your own, new for every order');
      need(text(symbol, SYMBOL), 'symbol required');
      need(side === 'buy' || side === 'sell', 'side must be buy or sell');
      need(whole(quantity, MAX_QUANTITY), `quantity must be 1 to ${MAX_QUANTITY}`);
      need(price === null || whole(price, MAX_PRICE), `price must be 1 to ${MAX_PRICE} cents, or missing`);
      need(typeof now === 'boolean', 'now must be true or false');
      const { order, repeated } = await run({ type: 'place', id, account, symbol, side, quantity, price, ...(now && { now }) });
      return { status: repeated ? 200 : 201, ...found(await exchange.read((e) => e.order(order!, account))) };
    }],
    ['GET', /^\/orders\/(\d{1,15})$/, async (call) => found(await exchange.read((e) => e.order(Number(call.params[0]), trader(call))))],
    ['DELETE', /^\/orders\/(\d{1,15})$/, async (call) => {
      const [account, order] = [trader(call), Number(call.params[0])];
      await run({ type: 'cancel', account, order });
      return found(await exchange.read((e) => e.order(order, account)));
    }],
    ['GET', /^\/account$/, async (call) => found(await exchange.read((e) => e.account(trader(call))))],
    ['GET', new RegExp(`^/shares/(${SYMBOL})$`), async ({ params }) => found(await exchange.read((e) => e.share(params[0])))],
    ['GET', new RegExp(`^/shares/(${SYMBOL})/feed$`), async ({ params, res }) => {
      const send = (position: number, data: object) => {
        // Too slow for the feed: cut off. On coming back it gets the whole book anew.
        if (res.writableLength > 1024 * 1024) res.destroy();
        else res.write(`id: ${position}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const leave = await exchange.follow(params[0], (position, share) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        send(position, { book: share });
      }, (position, events) => send(position, { events }));
      if (!leave) throw new HttpError(404, 'Not found');
      res.on('close', leave);
      if (res.destroyed) leave();
    }],
    ['POST', /^\/admin\/shares$/, async (call) => {
      admin(call);
      const { symbol, reference } = await call.body();
      need(text(symbol, SYMBOL) && whole(reference, MAX_PRICE), 'symbol and reference (price in cents) required');
      await run({ type: 'list', symbol, reference });
      return { status: 204 };
    }],
    ['POST', new RegExp(`^/admin/shares/(${SYMBOL})/open$`), async (call) => {
      admin(call);
      await run({ type: 'open', symbol: call.params[0] });
      return found(await exchange.read((e) => e.share(call.params[0])));
    }],
    ['POST', /^\/admin\/deposits$/, async (call) => {
      admin(call);
      const { id, account, cash = 0, symbol, shares = 0 } = await call.body();
      need(text(id, '[\\w-]{1,40}') && text(account, '[\\w-]{1,40}'), 'id and account required');
      need(whole(cash, 1e12, 0) && whole(shares, 1e9, 0) && (symbol === undefined ? shares === 0 : text(symbol, SYMBOL)), 'Invalid cash, symbol or shares');
      await run({ type: 'deposit', id, account, cash, ...(symbol !== undefined && { symbol, shares }) });
      return { status: 204 };
    }],
    ['GET', /^\/admin\/totals$/, async (call) => (admin(call), { body: await exchange.read((e) => e.totals()) })],
  ]);
}
