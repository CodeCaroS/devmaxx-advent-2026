import type { Provider } from './provider-client.ts';
import type { Operation, Store } from './store.ts';

export function createPayments(store: Store, provider: Provider) {
  async function execute(op: Operation) {
    const outcome = await provider.execute(op.id, op.kind, op.amountCents, op.chargeId);
    if (outcome !== 'unknown') await store.settle(op.id, outcome);
    return (await store.get(op.id))!;
  }
  return {
    async charge(idemKey: string, orderId: string, amountCents: number) {
      const { operation, created } = await store.beginCharge(idemKey, orderId, amountCents);
      return created ? execute(operation) : operation;
    },
    async refund(idemKey: string, chargeId: string, amountCents: number) {
      const { operation, created } = await store.beginRefund(idemKey, chargeId, amountCents);
      return created ? execute(operation) : operation;
    },
    /** Asks again about everything that has no result yet: lost answers and requests of crashed instances. */
    async recover(limit = 20) {
      const open = await store.claimOpen(limit);
      await Promise.all(open.map(execute));
      return open.length === limit;
    },
  };
}
export type Payments = ReturnType<typeof createPayments>;
