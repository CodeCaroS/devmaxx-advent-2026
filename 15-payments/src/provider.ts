import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createApi, HttpError, need } from './http.ts';
import { sign } from './webhook.ts';

export interface ProviderOptions {
  latencyMs: number;
  /** Fails before anything is charged. */
  errorRate: number;
  /** Charges the card, then never answers. The dangerous case. */
  lostRate: number;
  webhook?: { url: string; secret: string };
  random?: () => number;
}

/** A fake card provider. It keeps its own books, in memory, so that ours can be compared with them. */
export function createFakeProvider({ latencyMs, errorRate, lostRate, webhook, random = Math.random }: ProviderOptions) {
  const done = new Map<string, { kind: string; cents: number; ref: string }>();
  let requests = 0;

  async function notify(key: string, ref: string) {
    if (!webhook) return;
    const body = JSON.stringify({ key, ref });
    // Twice on purpose: real providers deliver at least once.
    for (let i = 0; i < 2; i++) {
      await sleep(300);
      await fetch(webhook.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(webhook.secret, body, Math.floor(Date.now() / 1000)) }, body }).catch(() => {});
    }
  }

  const server = createApi([
    ['GET', /^\/health$/, () => ({ body: { ok: true } })],
    ['GET', /^\/report$/, () => {
      const sum = (kind: string) => [...done.values()].filter((d) => d.kind === kind).reduce((s, d) => s + d.cents, 0);
      return { body: { requests, operations: done.size, chargedCents: sum('charge'), refundedCents: sum('refund') } };
    }],
    ['POST', /^\/(charge|refund)s$/, async ({ params: [kind], headers, body }) => {
      requests++;
      const key = headers['idempotency-key'];
      const { amountCents, chargeKey } = await body();
      need(typeof key === 'string' && typeof amountCents === 'number', 'Idempotency-Key and amountCents required');
      await sleep(latencyMs * (0.5 + random()));
      if (random() < errorRate) throw new HttpError(500, 'Provider error');
      if (kind === 'charge' && amountCents % 100 === 13) return { status: 402, body: { reason: 'card_declined' } }; // test cards: amounts ending in 13
      if (kind === 'refund' && !done.has(String(chargeKey))) return { status: 402, body: { reason: 'unknown_charge' } };
      let entry = done.get(key);
      if (!entry) {
        done.set(key, (entry = { kind, cents: amountCents, ref: `prov_${randomUUID()}` }));
        void notify(key, entry.ref);
        if (random() < lostRate) await sleep(60_000, undefined, { ref: false });
      }
      return { body: { ref: entry.ref } };
    }],
  ]);
  return { server, done };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  createFakeProvider({
    latencyMs: Number(env.LATENCY_MS ?? 60),
    errorRate: Number(env.ERROR_RATE ?? 0),
    lostRate: Number(env.LOST_RATE ?? 0),
    webhook: env.WEBHOOK_URL ? { url: env.WEBHOOK_URL, secret: env.WEBHOOK_SECRET ?? '' } : undefined,
  }).server.listen(Number(env.PORT ?? 4000), '0.0.0.0', () => console.log('Fake provider ready'));
  process.on('SIGTERM', () => process.exit(0));
}
