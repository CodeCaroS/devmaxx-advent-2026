import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auctionPrice } from '../src/auction.ts';
import type { Side } from '../src/book.ts';
import { createEngine, Refused, type Command, type Event } from '../src/engine.ts';

let counter = 0;
function start({ open = true, people = ['ann', 'bob', 'cat', 'dan'] } = {}) {
  const engine = createEngine();
  const events: Event[] = [];
  const run = (c: Command) => {
    engine.check(c);
    const result = engine.apply(c);
    events.push(...result.events);
    return result.order!;
  };
  run({ type: 'list', symbol: 'X', reference: 100 });
  for (const account of people) run({ type: 'deposit', id: `start-${account}`, account, cash: 1_000_000, symbol: 'X', shares: 1000 });
  if (open) run({ type: 'open', symbol: 'X' });
  const place = (account: string, side: Side, quantity: number, price: number | null, more = {}) => run({ type: 'place', id: `o${counter++}`, account, symbol: 'X', side, quantity, price, ...more });
  const trades = () => events.flatMap((e) => ('trade' in e ? [[e.trade.price, e.trade.quantity]] : []));
  return { engine, run, place, events, trades };
}
const rule = (message: RegExp) => (e: Error) => e instanceof Refused && message.test(e.message);

test('best price first, then whoever came first; the price of the waiting order counts', () => {
  const { engine, place, trades } = start();
  const late = place('bob', 'sell', 10, 101);
  const first = place('ann', 'sell', 10, 100);
  const second = place('cat', 'sell', 10, 100);
  place('dan', 'buy', 25, 105);
  assert.deepEqual(trades(), [[100, 10], [100, 10], [101, 5]]);
  assert.deepEqual([first, second].map((id, i) => engine.order(id, ['ann', 'cat'][i])!.status), ['filled', 'filled']);
  assert.equal(engine.order(late, 'bob')!.filled, 5);
  assert.deepEqual(engine.account('dan'), { cash: 1_000_000 - 2505, cashHeld: 0, shares: { X: { owned: 1025, held: 0 } } });
  assert.deepEqual(engine.share('X')!.sell, [{ price: 101, quantity: 5 }]);
});

test('a partly filled order keeps its place; cancelling gives back what was set aside', () => {
  const { engine, place, run } = start();
  const a = place('ann', 'buy', 10, 100);
  const b = place('bob', 'buy', 10, 100);
  place('cat', 'sell', 4, 100);
  place('cat', 'sell', 8, 100);
  assert.deepEqual([engine.order(a, 'ann')!.filled, engine.order(b, 'bob')!.filled], [10, 2]);
  assert.equal(engine.account('bob')!.cashHeld, 800);
  run({ type: 'cancel', account: 'bob', order: b });
  assert.equal(engine.account('bob')!.cashHeld, 0);
  assert.throws(() => run({ type: 'cancel', account: 'bob', order: b }), rule(/Already cancelled/));
  assert.throws(() => run({ type: 'cancel', account: 'bob', order: a }), { reason: 'unknown' });
});

test('now or never, and without a price at most ten percent away', () => {
  const { engine, place, trades } = start();
  place('ann', 'sell', 5, 100);
  place('ann', 'sell', 5, 109);
  place('ann', 'sell', 5, 200);
  const quick = place('bob', 'buy', 50, 100, { now: true });
  assert.deepEqual([engine.order(quick, 'bob')!.filled, engine.order(quick, 'bob')!.status], [5, 'cancelled']);
  const any = place('bob', 'buy', 50, null);
  assert.equal(engine.order(any, 'bob')!.filled, 5);
  assert.deepEqual(trades(), [[100, 5], [109, 5]], 'nobody pays 200 by accident');
  assert.equal(engine.account('bob')!.cashHeld, 0);
});

test('nobody trades with himself, sells what he does not have or spends money twice', () => {
  const { engine, place, trades } = start();
  const old = place('ann', 'sell', 10, 100);
  place('ann', 'buy', 10, 100);
  assert.deepEqual([trades(), engine.order(old, 'ann')!.status], [[], 'cancelled']);
  place('bob', 'sell', 600, 150);
  assert.throws(() => place('bob', 'sell', 401, 150), rule(/Not enough shares/));
  place('bob', 'buy', 9000, 90);
  assert.throws(() => place('bob', 'buy', 2112, 90), rule(/Not enough money/));
  place('bob', 'buy', 2111, 90);
});

test('the same request twice is one order; the same id for something else is refused', () => {
  const { engine, run } = start();
  const c: Command = { type: 'place', id: 'once', account: 'ann', symbol: 'X', side: 'buy', quantity: 1, price: 50 };
  const order = run(c);
  assert.throws(() => run({ ...c }), { reason: 'repeated', order });
  assert.throws(() => run({ ...c, quantity: 2 }), rule(/something else/));
  assert.deepEqual(engine.share('X')!.buy, [{ price: 50, quantity: 1 }]);
});

test('the open: one price for all, most shares traded, early orders served first', () => {
  const { engine, place, run, trades } = start({ open: false });
  const [a, b, c] = [place('ann', 'buy', 100, 105), place('bob', 'buy', 100, 102), place('ann', 'buy', 50, 102)];
  place('cat', 'sell', 80, 98);
  place('dan', 'sell', 100, 101);
  assert.throws(() => place('dan', 'buy', 1, 90), rule(/one side/));
  assert.throws(() => place('ann', 'buy', 1, null), rule(/Before the open/));
  assert.deepEqual(trades(), []);
  run({ type: 'open', symbol: 'X' });
  assert.deepEqual(trades(), [[101, 180]]);
  assert.deepEqual([engine.order(a, 'ann')!, engine.order(b, 'bob')!, engine.order(c, 'ann')!].map((o) => [o.filled, o.averagePrice]), [[100, 101], [80, 101], [0, null]]);
  assert.equal(engine.account('ann')!.cashHeld, 50 * 102, 'the difference between 105 and 101 is free again');
  const { buy, sell } = engine.share('X')!;
  assert.deepEqual([buy, sell], [[{ price: 102, quantity: 70 }], []]);
});

test('auction price: compared with trying out every price', () => {
  assert.equal(auctionPrice([{ price: 9, quantity: 5 }], [{ price: 10, quantity: 5 }], 10), null);
  assert.equal(auctionPrice([], [], 10), null);
  for (let round = 0; round < 3000; round++) {
    const side = () => [...new Set(Array.from({ length: Math.floor(Math.random() * 6) }, () => 90 + Math.floor(Math.random() * 20)))].map((price) => ({ price, quantity: 1 + Math.floor(Math.random() * 5) }));
    const [buys, sells] = [side(), side()];
    const candidates = [...new Set([...buys, ...sells].map((l) => l.price))].sort((x, y) => x - y).map((price) => {
      const demand = buys.filter((l) => l.price >= price).reduce((s, l) => s + l.quantity, 0);
      const supply = sells.filter((l) => l.price <= price).reduce((s, l) => s + l.quantity, 0);
      return { price, volume: Math.min(demand, supply), rest: Math.abs(demand - supply) };
    }).filter((x) => x.volume);
    candidates.sort((x, y) => y.volume - x.volume || x.rest - y.rest || Math.abs(x.price - 100) - Math.abs(y.price - 100) || x.price - y.price);
    const [wanted] = candidates;
    assert.deepEqual(auctionPrice(buys, sells, 100), wanted ? { price: wanted.price, volume: wanted.volume } : null);
  }
});

/** The rules once more, as simple and slow as possible: one list, searched from the start every time. */
function simple() {
  type O = { id: number; account: string; side: Side; price: number; left: number };
  let book: O[] = [];
  const trades: number[][] = [];
  return {
    trades,
    book: () => book,
    cancel: (id: number) => void (book = book.filter((o) => o.id !== id)),
    place(o: O, now: boolean) {
      while (o.left) {
        const fits = book.filter((x) => x.side !== o.side && (o.side === 'buy' ? x.price <= o.price : x.price >= o.price));
        const [best] = fits.sort((x, y) => (o.side === 'buy' ? x.price - y.price : y.price - x.price) || x.id - y.id);
        if (!best) break;
        if (best.account === o.account) {
          this.cancel(best.id);
          continue;
        }
        const quantity = Math.min(best.left, o.left);
        trades.push([best.price, quantity]);
        best.left -= quantity;
        o.left -= quantity;
        if (!best.left) this.cancel(best.id);
      }
      if (o.left && !now) book.push(o);
    },
  };
}

test('20,000 random commands: the same trades as the simple version, and not a cent or share gets lost', () => {
  const { engine, place, run, trades } = start();
  const other = simple();
  const before = engine.totals();
  const mine: [number, string][] = [];
  const people = ['ann', 'bob', 'cat', 'dan'];
  for (let i = 0; i < 20_000; i++) {
    const account = people[Math.floor(Math.random() * 4)];
    try {
      if (Math.random() < 0.3 && mine.length) {
        const [id, owner] = mine[Math.floor(Math.random() * mine.length)];
        run({ type: 'cancel', account: owner, order: id });
        other.cancel(id);
      } else {
        const [side, quantity, price, now] = [Math.random() < 0.5 ? 'buy' : 'sell', 1 + Math.floor(Math.random() * 30), 90 + Math.floor(Math.random() * 20), Math.random() < 0.1] as const;
        const id = place(account, side, quantity, price, now ? { now } : {});
        other.place({ id, account, side, price, left: quantity }, now);
        mine.push([id, account]);
      }
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
    }
    if (i % 1000) continue;
    assert.deepEqual(engine.totals(), before);
    const { buy, sell } = engine.share('X', 1000)!;
    assert.ok(!buy[0] || !sell[0] || buy[0].price < sell[0].price, 'buyers and sellers who fit do not both wait');
    for (const [side, levels] of [['buy', buy], ['sell', sell]] as const) {
      const sums = new Map<number, number>();
      for (const o of other.book()) if (o.side === side) sums.set(o.price, (sums.get(o.price) ?? 0) + o.left);
      assert.deepEqual(new Map(levels.map((l) => [l.price, l.quantity])), sums);
    }
  }
  assert.ok(trades().length > 1000);
  assert.deepEqual(trades(), other.trades);
});
