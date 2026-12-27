export type Outcome = 'approved' | 'declined' | 'cancelled';
/** Both calls may be repeated with the same key; the provider then gives the same answer again. */
export interface Payments {
  charge(key: string, amountCents: number, card: string): Promise<Outcome>;
  /** Forbids the key forever, unless it was charged already: then the answer is approved. */
  cancel(key: string): Promise<Outcome>;
}

export function createPayments(url: string, timeoutMs: number): Payments {
  async function call(method: string, key: string, body?: object) {
    const res = await fetch(`${url}/charges/${encodeURIComponent(key)}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs), // covers reading the answer too
    });
    const { status } = (await res.json()) as { status?: Outcome };
    if (!res.ok || !['approved', 'declined', 'cancelled'].includes(status!)) throw new Error(`Provider answered ${res.status}`);
    return status!;
  }
  return {
    charge: (key, amountCents, card) => call('PUT', key, { amountCents, card }),
    cancel: (key) => call('DELETE', key),
  };
}
