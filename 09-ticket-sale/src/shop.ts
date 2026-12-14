import type { Payment } from './payment.ts';
import { PaymentDeclined } from './payment.ts';

export type SeatView = { id: number; label: string; priceCents: number; state: 'free' | 'held' | 'sold' };
export type Order = {
  id: string;
  customer: string;
  seatIds: number[];
  amountCents: number;
  status: 'pending' | 'paid' | 'declined' | 'refund_pending' | 'refunded';
  paymentRef: string | null;
};
export type HoldResult = { ok: true; holdUntil: number } | { ok: false; reason: 'unavailable' | 'limit' };

/** Postgres in production. The database decides who holds or owns a seat; this module never does. */
export type SeatDatabase = {
  seatMap(): Promise<SeatView[]>;
  /** All seats or none, at most maxSeats per customer even across parallel requests. */
  hold(customer: string, seatIds: number[], holdMs: number, maxSeats: number): Promise<HoldResult>;
  /** Extends the customer's valid holds; true only if every seat was still held by them. */
  extendHold(customer: string, seatIds: number[], ms: number): Promise<boolean>;
  releaseHold(customer: string, seatIds: number[]): Promise<void>;
  /** Creates the order, or returns the existing one for this customer and key. */
  beginOrder(customer: string, key: string, seatIds: number[]): Promise<Order>;
  /** Marks the seats sold and the order paid in one transaction; 'lost' if they no longer belong to the customer. */
  settle(order: Order, paymentRef: string): Promise<'paid' | 'lost'>;
  /** Moves an order from one status to another, only if it still has the first. */
  transition(orderId: string, from: Order['status'], to: Order['status']): Promise<boolean>;
};

/** Anything the client can fix or must know; `status` is the HTTP code. */
export class ShopError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export type ShopOptions = {
  db: SeatDatabase;
  payment: Payment;
  clock: () => number;
  saleStart: number;
  seatCount: number;
  maxSeats: number; // per customer
  holdMs: number;
  payExtendMs: number; // a hold is stretched to this before the customer is charged
  payTimeoutMs: number; // must be well below payExtendMs
  mapTtlMs: number;
};

export function createShop(o: ShopOptions) {
  let cached: { at: number; seats: Promise<SeatView[]> } | null = null;

  function checkSeats(seatIds: unknown): number[] {
    const ids = seatIds;
    const valid =
      Array.isArray(ids) && ids.length >= 1 && ids.length <= o.maxSeats && ids.every((id) => Number.isInteger(id) && id >= 1 && id <= o.seatCount) && new Set(ids).size === ids.length;
    if (!valid) throw new ShopError(400, 'invalid_seats');
    return [...(ids as number[])].sort((a, b) => a - b);
  }
  const requireOpen = () => {
    if (o.clock() < o.saleStart) throw new ShopError(403, 'sale_not_open');
  };

  async function refund(order: Order) {
    // Safe to repeat: the provider refunds a key once and knows nothing about keys that were never charged.
    await o.payment.refund(order.id);
    await o.db.transition(order.id, 'refund_pending', 'refunded');
  }

  return {
    /** The map may be up to mapTtlMs old. Only a hold decides whether a seat is free. */
    seatMap(): Promise<SeatView[]> {
      const now = o.clock();
      if (!cached || now - cached.at >= o.mapTtlMs) {
        const entry = { at: now, seats: o.db.seatMap() };
        cached = entry;
        entry.seats.catch(() => {
          if (cached === entry) cached = null; // do not keep a failure
        });
      }
      return cached.seats;
    },

    async hold(customer: string, seatIds: unknown) {
      requireOpen();
      const ids = checkSeats(seatIds);
      const result = await o.db.hold(customer, ids, o.holdMs, o.maxSeats);
      if (!result.ok) throw new ShopError(409, result.reason === 'limit' ? 'seat_limit' : 'seat_unavailable');
      return { seatIds: ids, holdUntil: result.holdUntil };
    },

    async buy(customer: string, key: string, seatIds: unknown): Promise<Order> {
      requireOpen();
      const ids = checkSeats(seatIds);
      const order = await o.db.beginOrder(customer, key, ids);
      // The same key with other seats is a client bug, not a retry.
      if (order.seatIds.join() !== ids.join()) throw new ShopError(409, 'idempotency_key_reused');

      if (order.status === 'paid') return order;
      if (order.status === 'declined') throw new ShopError(402, 'payment_declined');
      if (order.status === 'refunded') throw new ShopError(409, 'hold_lost_refunded');
      if (order.status === 'refund_pending') {
        await refund(order);
        throw new ShopError(409, 'hold_lost_refunded');
      }

      // Stretch the hold first, so it cannot run out while the provider is working. It must still be valid now.
      // If it is not, an earlier try may have charged before the hold ran out: refund by the same key.
      if (!(await o.db.extendHold(customer, ids, o.payExtendMs))) {
        // A parallel try of the same order may have finished meanwhile (its seats are sold, so no hold is left). Never refund that.
        if (!(await o.db.transition(order.id, 'pending', 'refund_pending'))) return this.buy(customer, key, seatIds);
        await refund(order);
        throw new ShopError(409, 'hold_expired');
      }

      // No database transaction is open here. A timeout does not mean "not charged": the retry uses the same key.
      let ref: string;
      try {
        ref = (await withTimeout(o.payment.charge(order.id, order.amountCents), o.payTimeoutMs)).ref;
      } catch (error) {
        if (!(error instanceof PaymentDeclined)) throw new ShopError(502, 'payment_unavailable');
        await o.db.transition(order.id, 'pending', 'declined');
        await o.db.releaseHold(customer, ids);
        throw new ShopError(402, 'payment_declined');
      }

      if ((await o.db.settle(order, ref)) === 'paid') return { ...order, status: 'paid' as const, paymentRef: ref };
      // Paid, but the seats are gone (the extension was not enough, or another try of the same order lost them).
      await refund(order);
      throw new ShopError(409, 'hold_lost_refunded');
    },
  };
}
export type Shop = ReturnType<typeof createShop>;

function withTimeout<R>(promise: Promise<R>, ms: number): Promise<R> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('payment timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
