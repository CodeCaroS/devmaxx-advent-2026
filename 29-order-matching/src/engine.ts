import { auctionPrice } from './auction.ts';
import { createSide, type BookSide, type Order, type Side } from './book.ts';

export type Command =
  | { type: 'list'; symbol: string; reference: number }
  | { type: 'deposit'; id: string; account: string; cash?: number; symbol?: string; shares?: number }
  | { type: 'place'; id: string; account: string; symbol: string; side: Side; quantity: number; price: number | null; now?: boolean }
  | { type: 'cancel'; account: string; order: number }
  | { type: 'open'; symbol: string };
/** What the public may know. Nobody sees who stands behind an order. */
export type Event = { symbol: string } & ({ trade: { price: number; quantity: number } } | { level: { side: Side; price: number; quantity: number } } | { phase: 'auction' | 'open' });

/** The command breaks a rule. Nothing has changed. */
export class Refused extends Error {
  readonly reason: 'unknown' | 'rule' | 'repeated';
  /** For a repeated command: what the first one gave. */
  readonly order?: number;
  constructor(reason: 'unknown' | 'rule' | 'repeated', message: string, order?: number) {
    super(message);
    this.reason = reason;
    this.order = order;
  }
}
interface Account {
  cash: number;
  /** Set aside for open buy orders. */
  cashHeld: number;
  shares: Map<string, { owned: number; held: number }>;
  /** The ids this account has used, so that a repeated request is recognised. */
  seen: Map<string, { order: number; content: string }>;
}
interface Share {
  phase: 'auction' | 'open';
  last: number;
  buy: BookSide;
  sell: BookSide;
  /** Who stands on which side during the auction. */
  sides: Map<string, Side>;
}
/** An order without a price may move this far from the last one. Otherwise a single order could empty the whole book. */
const BAND = 0.1;

/**
 * The exchange. One command after the other, no clock, no chance, no waiting. So the same commands in the same
 * order always give the same result, down to the last cent. Everything else is built on that.
 */
export function createEngine() {
  const accounts = new Map<string, Account>();
  const shares = new Map<string, Share>();
  const orders = new Map<number, Order>();
  let commands = 0;

  const holding = (account: Account, symbol: string) => {
    let h = account.shares.get(symbol);
    if (!h) account.shares.set(symbol, (h = { owned: 0, held: 0 }));
    return h;
  };
  const refuse = (message: string): never => {
    throw new Refused('rule', message);
  };
  const unknown = (what: string): never => {
    throw new Refused('unknown', `Unknown ${what}`);
  };

  /** Throws if the command is not allowed. Changes nothing, so a refused command need not be written down. */
  function check(c: Command) {
    if (c.type === 'list') return shares.has(c.symbol) ? refuse('Already listed') : undefined;
    if (c.type === 'open') return (shares.get(c.symbol) ?? unknown('share')).phase === 'open' ? refuse('Already open') : undefined;
    if (c.type === 'cancel') {
      const order = orders.get(c.order);
      if (order?.account !== c.account) return unknown('order'); // also for orders of others: not even their existence is told
      return order.status === 'open' ? undefined : refuse(`Already ${order.status}`);
    }
    const account = accounts.get(c.account);
    const before = account?.seen.get(c.id);
    if (before) {
      if (before.content !== JSON.stringify(c)) refuse('This id belongs to something else');
      throw new Refused('repeated', 'Seen before', before.order);
    }
    if (c.type === 'deposit') return c.symbol && !shares.has(c.symbol) ? unknown('share') : undefined;
    if (!account) return unknown('account');
    const share = shares.get(c.symbol) ?? unknown('share');
    if (share.phase === 'auction') {
      if (c.price === null || c.now) refuse('Before the open only orders with a price that wait');
      // At one common price there is no telling whether somebody would trade with himself.
      if ((share.sides.get(c.account) ?? c.side) !== c.side) refuse('Before the open only one side');
    }
    if (c.side === 'sell') {
      const h = account.shares.get(c.symbol);
      if (!h || h.owned - h.held < c.quantity) refuse('Not enough shares');
    } else if (account.cash - account.cashHeld < limit(share, c) * c.quantity) refuse('Not enough money');
  }
  const limit = (share: Share, c: { side: Side; price: number | null }) =>
    c.price ?? Math.max(1, c.side === 'buy' ? Math.floor(share.last * (1 + BAND)) : Math.ceil(share.last * (1 - BAND)));

  /** Money and shares change hands. Both have been set aside before, so this cannot fail. */
  function trade(buy: Order, sell: Order, quantity: number, price: number) {
    const [buyer, seller] = [accounts.get(buy.account)!, accounts.get(sell.account)!];
    buyer.cashHeld -= buy.price * quantity; // set aside was the limit, maybe more than the price
    buyer.cash -= price * quantity;
    seller.cash += price * quantity;
    holding(buyer, buy.symbol).owned += quantity;
    const h = holding(seller, sell.symbol);
    h.owned -= quantity;
    h.held -= quantity;
    buy.value += price * quantity;
    sell.value += price * quantity;
  }
  /** The rest of an order will never be traded: give back what was set aside for it. */
  function end(order: Order, status: 'filled' | 'cancelled') {
    order.status = status;
    const account = accounts.get(order.account)!;
    if (order.side === 'buy') account.cashHeld -= order.price * order.left;
    else holding(account, order.symbol).held -= order.left;
  }
  const levelNow = (share: Share, order: Order): Event => ({ symbol: order.symbol, level: { side: order.side, price: order.price, quantity: share[order.side].quantityAt(order.price) } });

  function place(c: Command & { type: 'place' }, events: Event[]) {
    const share = shares.get(c.symbol)!;
    const account = accounts.get(c.account)!;
    const order: Order = { id: commands, account: c.account, symbol: c.symbol, side: c.side, price: limit(share, c), quantity: c.quantity, left: c.quantity, status: 'open', value: 0 };
    orders.set(order.id, order);
    account.seen.set(c.id, { order: order.id, content: JSON.stringify(c) });
    if (c.side === 'buy') account.cashHeld += order.price * order.quantity;
    else holding(account, c.symbol).held += order.quantity;

    if (share.phase === 'auction') share.sides.set(c.account, c.side);
    else {
      const against = share[c.side === 'buy' ? 'sell' : 'buy'];
      for (let level; order.left && (level = against.best()) && (c.side === 'buy' ? level.price <= order.price : level.price >= order.price); ) {
        const other = level.first!;
        if (other.account === order.account) {
          // Nobody trades with himself, that would only fake activity. The older order gives way.
          against.remove(other);
          end(other, 'cancelled');
        } else {
          const quantity = Math.min(order.left, other.left);
          // At the price of the one who was there first.
          trade(c.side === 'buy' ? order : other, c.side === 'buy' ? other : order, quantity, other.price);
          order.left -= quantity;
          against.reduce(other, quantity);
          if (!other.left) {
            against.remove(other);
            end(other, 'filled');
          }
          share.last = other.price;
          events.push({ symbol: c.symbol, trade: { price: other.price, quantity } });
        }
        events.push(levelNow(share, other));
      }
    }
    if (!order.left) end(order, 'filled');
    else if (c.now || c.price === null) end(order, 'cancelled');
    else {
      share[c.side].add(order);
      events.push(levelNow(share, order));
    }
    return order.id;
  }

  function open(symbol: string, events: Event[]) {
    const share = shares.get(symbol)!;
    const found = auctionPrice(share.buy.all(), share.sell.all(), share.last);
    if (found) {
      const touched = new Map<string, Event>();
      for (let left = found.volume; left; ) {
        const [buy, sell] = [share.buy.best()!.first!, share.sell.best()!.first!];
        const quantity = Math.min(left, buy.left, sell.left);
        trade(buy, sell, quantity, found.price);
        for (const order of [buy, sell]) {
          share[order.side].reduce(order, quantity);
          if (!order.left) {
            share[order.side].remove(order);
            end(order, 'filled');
          }
          touched.set(`${order.side}${order.price}`, levelNow(share, order));
        }
        left -= quantity;
      }
      share.last = found.price;
      events.push({ symbol, trade: { price: found.price, quantity: found.volume } }, ...touched.values());
    }
    share.phase = 'open';
    share.sides.clear();
    events.push({ symbol, phase: 'open' });
  }

  return {
    check,
    /** Carries out a command that check has let through. */
    apply(c: Command): { order?: number; events: Event[] } {
      commands++;
      const events: Event[] = [];
      if (c.type === 'list') {
        shares.set(c.symbol, { phase: 'auction', last: c.reference, buy: createSide('buy'), sell: createSide('sell'), sides: new Map() });
        events.push({ symbol: c.symbol, phase: 'auction' });
      } else if (c.type === 'deposit') {
        let account = accounts.get(c.account);
        if (!account) accounts.set(c.account, (account = { cash: 0, cashHeld: 0, shares: new Map(), seen: new Map() }));
        account.cash += c.cash ?? 0;
        if (c.symbol) holding(account, c.symbol).owned += c.shares ?? 0;
        account.seen.set(c.id, { order: 0, content: JSON.stringify(c) });
      } else if (c.type === 'place') return { order: place(c, events), events };
      else if (c.type === 'cancel') {
        const order = orders.get(c.order)!;
        const share = shares.get(order.symbol)!;
        share[order.side].remove(order);
        end(order, 'cancelled');
        events.push(levelNow(share, order));
      } else open(c.symbol, events);
      return { events };
    },
    order(id: number, account: string) {
      const o = orders.get(id);
      if (o?.account !== account) return null;
      return { id: o.id, symbol: o.symbol, side: o.side, price: o.price, quantity: o.quantity, filled: o.quantity - o.left, averagePrice: o.left === o.quantity ? null : o.value / (o.quantity - o.left), status: o.status };
    },
    account(name: string) {
      const a = accounts.get(name);
      return a ? { cash: a.cash, cashHeld: a.cashHeld, shares: Object.fromEntries(a.shares) } : null;
    },
    share(symbol: string, depth = 10) {
      const s = shares.get(symbol);
      return s ? { symbol, phase: s.phase, last: s.last, buy: s.buy.top(depth), sell: s.sell.top(depth) } : null;
    },
    symbols: () => [...shares.keys()],
    count: () => commands,
    /** Everything, in a form that can be compared: after a restart it must be exactly the same. */
    dump: () =>
      JSON.stringify({
        commands,
        accounts: [...accounts].map(([name, a]) => [name, a.cash, a.cashHeld, [...a.shares].map(([s, h]) => [s, h.owned, h.held]), [...a.seen]]),
        shares: [...shares].map(([name, s]) => [name, s.phase, s.last, s.buy.all(), s.sell.all(), [...s.sides]]),
        orders: [...orders.values()].map((o) => [o.id, o.left, o.status, o.value, o.previous?.id, o.next?.id]),
      }),
    /** Adds everything up. Trading may move money and shares, but never create or lose them. */
    totals() {
      const sum = { cash: 0, shares: {} as Record<string, number>, wrong: 0 };
      const held = new Map<string, number>();
      for (const o of orders.values()) {
        if (o.status !== 'open') continue;
        const key = o.side === 'buy' ? o.account : `${o.account} ${o.symbol}`;
        held.set(key, (held.get(key) ?? 0) + (o.side === 'buy' ? o.price * o.left : o.left));
      }
      for (const [name, a] of accounts) {
        sum.cash += a.cash;
        if (a.cashHeld !== (held.get(name) ?? 0) || a.cash < a.cashHeld) sum.wrong++;
        for (const [symbol, h] of a.shares) {
          sum.shares[symbol] = (sum.shares[symbol] ?? 0) + h.owned;
          if (h.held !== (held.get(`${name} ${symbol}`) ?? 0) || h.owned < h.held) sum.wrong++;
        }
      }
      return sum;
    },
  };
}
export type Engine = ReturnType<typeof createEngine>;
