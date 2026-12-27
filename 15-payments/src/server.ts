import { createApi, HttpError, need, type Call } from './http.ts';
import type { Payments } from './payments.ts';
import type { Operation, Store } from './store.ts';
import { verify } from './webhook.ts';

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const MAX_CENTS = 100_000_000;

export function createApp({ store, payments, webhookSecret, now = Date.now }: { store: Store; payments: Payments; webhookSecret: string; now?: () => number }) {
  const idemKey = ({ headers }: Call) => {
    const key = headers['idempotency-key'];
    need(typeof key === 'string' && /^[\x21-\x7e]{8,200}$/.test(key), 'Idempotency-Key header with 8 to 200 characters required');
    return key;
  };
  const cents = (value: unknown) => {
    need(Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_CENTS, `amountCents must be a whole number from 1 to ${MAX_CENTS}`);
    return value as number;
  };
  // 202 while the result is open: "ask again", neither yes nor no.
  const answer = (op: Operation) => ({ status: { processing: 202, succeeded: 201, failed: 402 }[op.status], body: op });

  return createApi([
    ['GET', /^\/health$/, async () => ({ body: { ok: true, open: (await store.audit()).open } })],
    ['GET', /^\/audit$/, async () => ({ body: await store.audit() })],
    ['POST', /^\/payments$/, async (call) => {
      const key = idemKey(call);
      const { orderId, amountCents } = await call.body();
      need(typeof orderId === 'string' && /^[\w-]{1,64}$/.test(orderId), 'orderId required');
      return answer(await payments.charge(key, orderId, cents(amountCents)));
    }],
    ['GET', new RegExp(`^/payments/${UUID}$`), async ({ params }) => {
      const op = await store.get(params[0]);
      if (!op) throw new HttpError(404, 'No such payment');
      return { body: op };
    }],
    ['POST', new RegExp(`^/payments/${UUID}/refunds$`), async (call) => {
      const key = idemKey(call);
      return answer(await payments.refund(key, call.params[0], cents((await call.body()).amountCents)));
    }],
    ['POST', /^\/webhooks\/provider$/, async (call) => {
      // Our own provider sends JSON.stringify output, so parsing and writing again gives the signed text.
      const event = await call.body();
      if (!verify(webhookSecret, JSON.stringify(event), call.headers['x-signature'] as string | undefined, now())) throw new HttpError(401, 'Bad signature');
      need(typeof event.key === 'string' && new RegExp(`^${UUID}$`).test(event.key) && typeof event.ref === 'string', 'key and ref required');
      // Duplicates and late arrivals are fine: settle changes an operation only once.
      return { body: { applied: await store.settle(event.key, { ok: true, ref: event.ref }) } };
    }],
  ]);
}
