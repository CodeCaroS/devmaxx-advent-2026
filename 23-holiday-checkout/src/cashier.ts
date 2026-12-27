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
      // Too late? We may have asked for the money before, then only the provider knows whether it was taken.
      outcome = due.overdue ? await payments.cancel(due.id) : await payments.charge(due.id, due.amountCents, due.card);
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
    /** Independent of the provider and of step. true: there may be more. */
    expire: async () => (await shop.expireUntouched(holdMs, 500)) === 500,
    idle: () => Promise.all(running),
  };
}
