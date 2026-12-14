import type { Job } from './policy.ts';

export type SendResult =
  | { kind: 'sent' }
  | { kind: 'invalid_token' }
  | { kind: 'permanent'; error: string }
  | { kind: 'retry'; error: string; retryAfterMs?: number; throttled?: boolean };

export interface Provider {
  send(job: Job, token: string, now: number): Promise<SendResult>;
}

export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header); // the other legal form: an HTTP date
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function createProvider(url: string, timeoutMs: number): Provider {
  return {
    async send(job, token, now) {
      try {
        // The notification id is the stable id: the same id on every attempt lets the provider or the
        // device recognise a repeat. We cannot do this ourselves, see README.
        const res = await fetch(`${url}/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-notification-id': job.id },
          body: JSON.stringify({ id: job.id, token, title: job.title, body: job.body, category: job.category }),
          // Shorter than the lease, so a running call cannot outlive the claim it belongs to.
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.arrayBuffer();
        if (res.ok) return { kind: 'sent' };
        if (res.status === 410) return { kind: 'invalid_token' };
        if (res.status === 429) return { kind: 'retry', error: 'HTTP 429', throttled: true, retryAfterMs: retryAfterMs(res.headers.get('retry-after'), now) };
        if (res.status >= 500) return { kind: 'retry', error: `HTTP ${res.status}`, retryAfterMs: retryAfterMs(res.headers.get('retry-after'), now) };
        return { kind: 'permanent', error: `HTTP ${res.status}` };
      } catch (error) {
        // Timeout, reset, lost answer: we do not know whether the push went out. Trying again is the only choice.
        return { kind: 'retry', error: (error as Error).message };
      }
    },
  };
}
