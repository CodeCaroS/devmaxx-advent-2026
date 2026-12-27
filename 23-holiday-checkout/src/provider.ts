// Fake payment provider with switchable trouble. PUT /mode {"delayMs", "failRate"}. Keeps everything in memory.
import { pathToFileURL } from 'node:url';
import { createApi, HttpError, need } from './http.ts';
import type { Outcome } from './payments.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createProvider(mode = { delayMs: 100, failRate: 0 }) {
  const charges = new Map<string, { status: Outcome; amountCents: number }>();
  let collected = 0; // counted at every real charge, so a double one would show
  const trouble = () => {
    if (Math.random() < mode.failRate) throw new HttpError(500, 'Internal error');
  };
  const server = createApi([
    ['PUT', /^\/mode$/, async ({ body }) => {
      const { delayMs = mode.delayMs, failRate = mode.failRate } = await body();
      need(typeof delayMs === 'number' && typeof failRate === 'number', 'delayMs and failRate must be numbers');
      Object.assign(mode, { delayMs, failRate });
      return { body: mode };
    }],
    ['PUT', /^\/charges\/([\w-]+)$/, async ({ params: [key], body }) => {
      const { amountCents, card } = await body();
      need(Number.isInteger(amountCents) && typeof card === 'string', 'amountCents and card required');
      trouble();
      if (!charges.has(key)) {
        const status = card === 'tok_declined' ? 'declined' : 'approved';
        charges.set(key, { status, amountCents: amountCents as number });
        if (status === 'approved') collected += amountCents as number;
      }
      // Slow after charging: the caller gives up, although the money is gone. That is the nasty case.
      await sleep(mode.delayMs * (0.7 + Math.random() * 0.6));
      return { body: charges.get(key) };
    }],
    ['DELETE', /^\/charges\/([\w-]+)$/, async ({ params: [key] }) => {
      trouble();
      if (!charges.has(key)) charges.set(key, { status: 'cancelled', amountCents: 0 });
      await sleep(mode.delayMs);
      return { body: charges.get(key) };
    }],
    ['GET', /^\/report$/, () => ({ body: { collected, approved: [...charges.values()].filter((c) => c.status === 'approved').length } })],
  ]);
  return { server, charges, mode, collected: () => collected };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 4000);
  createProvider().server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`Fake provider on port ${port}`));
}
