import type { Payment } from '../src/payment.ts';
import { PaymentDeclined } from '../src/payment.ts';
import type { Order, SeatDatabase, SeatView } from '../src/shop.ts';
import type { PollInput, PollResult, QueueStore } from '../src/waiting-room.ts';

export function fakeClock(start = Date.parse('2030-01-01T10:00:00Z')) {
  const clock = Object.assign(() => clock.now, { now: start, tick: (ms: number) => void (clock.now += ms) });
  return clock;
}

/** Same behaviour as the Redis script, in memory. The contract test in queue.test.ts keeps the two honest. */
export function fakeQueueStore() {
  const queue = new Map<string, number>();
  const active = new Map<string, number>();
  const seen = new Map<string, number>();
  let last: number | null = null;
  let pulse: number | null = null;
  let skipped = 0;
  let down = false;
  const first = () => [...queue].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
  const store: QueueStore & { down: boolean } = {
    get down() { return down; },
    set down(v) { down = v; },
    async poll(i: PollInput): Promise<PollResult> {
      if (down) throw new Error('Redis down');
      skipped += Math.max(0, i.now - (pulse ?? i.now) - 5000); // a silence of everybody does not count as waiting
      pulse = Math.max(pulse ?? i.now, i.now);
      const waited = i.now - skipped;
      for (const [v, until] of active) if (until <= i.now) active.delete(v);
      if (i.joinScore !== null && !queue.has(i.visitor)) queue.set(i.visitor, Number(i.joinScore));
      if (queue.has(i.visitor)) seen.set(i.visitor, waited);
      if (i.admit) {
        last ??= i.now;
        const n = Math.floor(((i.now - last) * i.ratePerSec) / 1000);
        if (n >= 1) {
          const want = Math.min(n, i.maxActive - active.size);
          let taken = 0;
          for (let tries = 0; taken < want && tries < want * 5 + 20; tries++) {
            const v = first();
            if (v === undefined) break;
            queue.delete(v);
            const s = seen.get(v);
            seen.delete(v);
            if (s !== undefined && s >= waited - i.staleMs) {
              active.set(v, i.now + i.sessionMs);
              taken++;
            }
          }
          last = taken === n ? last + (n * 1000) / i.ratePerSec : i.now;
        }
      }
      const mine = queue.get(i.visitor);
      // Like ZRANK: equal scores are ordered by member.
      const rank = mine === undefined ? null : [...queue].filter(([v, s]) => s < mine || (s === mine && v < i.visitor)).length;
      return { activeUntil: active.get(i.visitor) ?? null, rank, queued: queue.size };
    },
    async release(v) {
      if (down) throw new Error('Redis down');
      active.delete(v);
      queue.delete(v);
      seen.delete(v);
    },
  };
  return store;
}

/** In-memory seats with the same rules as the SQL. Methods yield to the event loop like real queries. */
export function fakeSeatDb(clock: () => number, seatCount = 10, price = 5000) {
  const seats = new Map<number, { held_by: string | null; until: number; order: string | null }>();
  for (let id = 1; id <= seatCount; id++) seats.set(id, { held_by: null, until: 0, order: null });
  const orders = new Map<string, Order & { key: string }>();
  const calls = { seatMap: 0, settle: 0 };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const live = (s: { held_by: string | null; until: number }) => s.held_by !== null && s.until > clock();
  const db: SeatDatabase = {
    async seatMap() {
      calls.seatMap++;
      return [...seats].map(([id, s]): SeatView => ({ id, label: `S${id}`, priceCents: price, state: s.order ? 'sold' : live(s) ? 'held' : 'free' }));
    },
    async hold(customer, ids, holdMs, max) {
      await tick();
      const owned = [...seats].filter(([id, s]) => !ids.includes(id) && (live(s) && s.held_by === customer || (s.order && s.held_by === customer))).length;
      if (owned + ids.length > max) return { ok: false, reason: 'limit' };
      if (!ids.every((id) => { const s = seats.get(id)!; return !s.order && (!live(s) || s.held_by === customer); })) return { ok: false, reason: 'unavailable' };
      for (const id of ids) Object.assign(seats.get(id)!, { held_by: customer, until: clock() + holdMs });
      return { ok: true, holdUntil: clock() + holdMs };
    },
    async extendHold(customer, ids, ms) {
      await tick();
      const ok = ids.every((id) => { const s = seats.get(id)!; return !s.order && s.held_by === customer && s.until > clock(); });
      if (ok) for (const id of ids) seats.get(id)!.until = Math.max(seats.get(id)!.until, clock() + ms);
      return ok;
    },
    async releaseHold(customer, ids) {
      for (const id of ids) if (seats.get(id)!.held_by === customer && !seats.get(id)!.order) seats.get(id)!.held_by = null;
    },
    async beginOrder(customer, key, ids) {
      await tick();
      let o = [...orders.values()].find((x) => x.customer === customer && x.key === key);
      if (!o) orders.set(key + customer, (o = { id: `order-${orders.size + 1}`, key, customer, seatIds: ids, amountCents: ids.length * price, status: 'pending', paymentRef: null }));
      return { ...o };
    },
    async settle(order, ref) {
      calls.settle++;
      await tick();
      const o = [...orders.values()].find((x) => x.id === order.id)!;
      if (o.status === 'paid') return 'paid';
      if (o.status !== 'pending') return 'lost';
      if (!order.seatIds.every((id) => { const s = seats.get(id)!; return s.held_by === order.customer && !s.order; })) {
        Object.assign(o, { status: 'refund_pending', paymentRef: ref });
        return 'lost';
      }
      for (const id of order.seatIds) seats.get(id)!.order = order.id;
      Object.assign(o, { status: 'paid', paymentRef: ref });
      return 'paid';
    },
    async transition(id, from, to) {
      const o = [...orders.values()].find((x) => x.id === id)!;
      if (o.status !== from) return false;
      o.status = to;
      return true;
    },
  };
  return { db, seats, orders, calls };
}

/** A provider with a ledger per key, a switchable decline and failure, and optional latency. */
export function fakePayment() {
  const charges = new Map<string, { amount: number; refunded: boolean }>();
  const state = { decline: false, failBeforeCharge: 0, failAfterCharge: 0, latency: async () => {}, calls: 0 };
  const payment: Payment = {
    async charge(key, amount) {
      state.calls++;
      await state.latency();
      if (state.failBeforeCharge-- > 0) throw new Error('provider unreachable');
      if (state.decline) throw new PaymentDeclined('card declined');
      if (!charges.has(key)) charges.set(key, { amount, refunded: false });
      if (state.failAfterCharge-- > 0) throw new Error('timeout after the charge went through');
      return { ref: key };
    },
    async refund(key) {
      const c = charges.get(key);
      if (!c || c.refunded) return false;
      c.refunded = true;
      return true;
    },
  };
  return { payment, charges, state, net: () => [...charges.values()].filter((c) => !c.refunded).reduce((n, c) => n + c.amount, 0) };
}
