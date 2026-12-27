import type { Buffer } from './buffer.ts';
import { createApi, HttpError, need } from './http.ts';
import { parseReport } from './points.ts';
import type { Store } from './store.ts';

const YEAR = 366 * 86_400_000;

export function createApp({ buffer, store, maxBacklog, now = Date.now }: { buffer: Buffer; store: Store; maxBacklog: number; now?: () => number }) {
  let backlog = 0;
  let measuredAt = -Infinity;
  /** Good enough if up to half a second old; asking Redis for every report would double the work. */
  async function full() {
    if (now() - measuredAt > 500) {
      measuredAt = now();
      backlog = await buffer.backlog();
    }
    return backlog >= maxBacklog;
  }

  return createApi(
    [
      ['GET', /^\/health$/, async () => (await buffer.backlog(), { body: { ok: true } })],
      ['POST', /^\/ingest$/, async ({ body }) => {
        const points = parseReport(await body(), now());
        // Refusing loudly keeps the promise: the agent still has the points and sends them again.
        if (await full()) throw new HttpError(503, 'Buffer full, keep the points and try again');
        await buffer.add(points);
        return { status: 202, body: { accepted: points.length } };
      }],
      ['GET', /^\/chart$/, async ({ query }) => {
        const host = query.get('host');
        const metric = query.get('metric');
        need(host && metric, 'host and metric required');
        const to = Number(query.get('to') ?? now());
        const from = Number(query.get('from') ?? to - 3600_000);
        const points = Number(query.get('points') ?? 300);
        need(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from < to && to - from <= 2 * YEAR, 'from and to must be Unix milliseconds, at most two years apart');
        need(Number.isInteger(points) && points >= 1 && points <= 2000, 'points must be 1 to 2000');
        return { body: await store.chart(host, metric, from, to, points, now()) };
      }],
      ['GET', /^\/status$/, async () => ({ body: { backlog: await buffer.backlog(), stored: await store.counts() } })],
    ],
    256 * 1024,
  );
}
