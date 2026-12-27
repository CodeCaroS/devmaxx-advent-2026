import { createBreaker } from './breaker.ts';
import type { Payments } from './payments.ts';
import type { Due, Shop } from './shop.ts';

export const retryDelayMs = (attempt: number, random = Math.random()) => Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 10)) * (0.5 + random / 2);

/** Collects the money for reserved orders. Several cashiers can work next to each other. */
export function createCashier(shop: Shop, payments: Payments, { concurrency = 40, timeoutMs = 2000, holdMs = 30 * 60_000, breaker = createBreaker() } = {}) {
  const running = new Set<Promise<void>>();
  let freed = () => {};

  async function handle(due: Due) {
    let outcome;
    try {
      if (!due.overdue) outcome = await payments.charge(due.id, due.amountCents, due.card);
      // Too late. But if we ever asked for the money, only the provider knows whether it was taken.
      else outcome = due.attempt === 1 ? 'cancelled' as const : await payments.cancel(due.id);
      breaker.record(true); // a declined card is a good answer too
    } catch (error) {
      // Paid or not? Unknown. The order keeps its goods and asks again with the same key.
      breaker.record(false);
      return shop.postpone(due, retryDelayMs(due.attempt));
    }
    await shop.finish(due.id, outcome === 'approved' ? 'paid' : outcome === 'declined' ? 'declined' : 'expired');
  }

  return {
    breaker,
    onFree: (fn: () => void) => (freed = fn),
    /** Takes as many orders as may run now. true: there may be more. */
    async step() {
      const permits = breaker.permits(concurrency - running.size);
      if (permits <= 0) return false;
      const due = await shop.claim(permits, timeoutMs * 2 + 10_000, holdMs);
      if (due.length) breaker.started();
      for (const order of due) {
        const task: Promise<void> = handle(order)
          .catch((error) => console.error(`Order ${order.id}:`, error.message)) // it comes back after its lease
          .finally(() => (running.delete(task), freed()));
        running.add(task);
      }
      return due.length === permits && running.size < concurrency;
    },
    idle: () => Promise.all(running),
  };
}
