/** Payment provider as the shop sees it. Both calls must be idempotent per key, like real providers. */
export type Payment = {
  /** Throws PaymentDeclined for a final "no"; any other error means "unknown, try again with the same key". */
  charge(key: string, amountCents: number): Promise<{ ref: string }>;
  /** Refunds the charge with this key; false if there was none or it was refunded already. */
  refund(key: string): Promise<boolean>;
};

export class PaymentDeclined extends Error {}

type Query = (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }>;

/**
 * Stand-in for a provider: an own table that records each key once. It is a separate "system":
 * no row of it is ever changed in the same transaction as seats or orders.
 */
export function createFakePayment(query: Query, latencyMs: number): Payment {
  const delay = () => new Promise((resolve) => setTimeout(resolve, latencyMs));
  return {
    async charge(key, amountCents) {
      await delay();
      await query('INSERT INTO charges (key, amount_cents) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, amountCents]);
      return { ref: key };
    },
    async refund(key) {
      await delay();
      const result = await query('UPDATE charges SET refunded = true WHERE key = $1 AND NOT refunded', [key]);
      return result.rowCount === 1;
    },
  };
}
