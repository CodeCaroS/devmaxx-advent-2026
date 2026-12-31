export type Side = 'buy' | 'sell';
export interface Order {
  id: number;
  account: string;
  symbol: string;
  side: Side;
  /** In cents. The most a buyer pays, the least a seller takes. */
  price: number;
  quantity: number;
  /** Not traded yet. */
  left: number;
  /** open: in the book. Otherwise over, whether completely filled or not. */
  status: 'open' | 'filled' | 'cancelled';
  /** Cents paid or received so far. */
  value: number;
  next?: Order;
  previous?: Order;
}
interface Level {
  price: number;
  quantity: number;
  first?: Order;
  last?: Order;
}

/** One side of the book of one share. Within a price it is a queue: whoever came first is served first. */
export function createSide(side: Side) {
  const levels = new Map<number, Level>();
  /** The best price is at the end, because that is where nearly everything happens. */
  const prices: number[] = [];
  const better = side === 'buy' ? (a: number, b: number) => a > b : (a: number, b: number) => a < b;
  /** Where this price is or belongs. */
  function place(price: number) {
    let [low, high] = [0, prices.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (better(price, prices[middle])) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  return {
    best: (): Level | undefined => levels.get(prices[prices.length - 1]),
    add(order: Order) {
      let level = levels.get(order.price);
      if (!level) {
        levels.set(order.price, (level = { price: order.price, quantity: 0 }));
        prices.splice(place(order.price), 0, order.price);
      }
      order.previous = level.last;
      if (level.last) level.last.next = order;
      else level.first = order;
      level.last = order;
      level.quantity += order.left;
    },
    /** Takes an order out of the queue, wherever it stands, without looking at the others. */
    remove(order: Order) {
      const level = levels.get(order.price)!;
      if (order.previous) order.previous.next = order.next;
      else level.first = order.next;
      if (order.next) order.next.previous = order.previous;
      else level.last = order.previous;
      order.next = order.previous = undefined;
      level.quantity -= order.left;
      if (level.first) return;
      levels.delete(order.price);
      prices.splice(place(order.price), 1);
    },
    /** Part of an order was traded. It keeps its place in the queue. */
    reduce(order: Order, quantity: number) {
      order.left -= quantity;
      levels.get(order.price)!.quantity -= quantity;
    },
    quantityAt: (price: number) => levels.get(price)?.quantity ?? 0,
    /** The best n prices, best first. */
    top: (n: number) => prices.slice(-n).reverse().map((price) => ({ price, quantity: levels.get(price)!.quantity })),
    all: () => prices.toReversed().map((price) => ({ price, quantity: levels.get(price)!.quantity })),
  };
}
export type BookSide = ReturnType<typeof createSide>;
