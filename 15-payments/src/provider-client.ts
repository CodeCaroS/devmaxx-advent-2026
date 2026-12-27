import type { Kind } from './store.ts';

/** 'unknown' is the honest answer to a timeout: the card may or may not have been charged. */
export type Outcome = { ok: true; ref: string } | { ok: false; reason: string } | 'unknown';
export interface Provider {
  /** The key makes repeating safe: the provider carries out one key once and answers the same afterwards. */
  execute(key: string, kind: Kind, amountCents: number, chargeKey: string | null): Promise<Outcome>;
}

export function createProviderClient(url: string, timeoutMs: number): Provider {
  return {
    async execute(key, kind, amountCents, chargeKey) {
      try {
        const res = await fetch(`${url}/${kind}s`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify({ amountCents, chargeKey }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = (await res.json()) as { ref?: string; reason?: string };
        if (res.status === 200 && body.ref) return { ok: true, ref: body.ref };
        // Only a clear "no" is a failure. Everything else, 500 included, says nothing about the money.
        if (res.status === 402) return { ok: false, reason: body.reason ?? 'declined' };
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
  };
}
