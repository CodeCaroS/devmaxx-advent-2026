import { createApi, HttpError, need, type Route } from './http.ts';
import { keyOf, seal } from './seal.ts';
import type { Store } from './store.ts';
import { midnight, wavesOf, yearFor, type Wave } from './zones.ts';

export interface Options {
  secret: string;
  /** For trying it out in June: cards may open at any moment, not only at New Year. */
  trial?: boolean;
  now?: () => number;
}
const ID = /^[\w-]{22,64}$/;
const DAY = 86_400_000;
const FOREVER = 'public, max-age=31536000, immutable';

export function createApp(store: Store, { secret, trial = false, now = Date.now }: Options) {
  const known = new Map<number, Wave[]>();
  const waves = () => {
    const year = yearFor(now());
    if (!known.has(year)) known.set(year, wavesOf(year));
    return known.get(year)!;
  };
  const text = (value: unknown, name: string, max: number) => {
    need(typeof value === 'string' && value.trim() && value.length <= max, `${name} must be 1 to ${max} characters`);
    return value.trim();
  };
  const cardId = (value: string) => {
    need(ID.test(value), 'The id must be 22 to 64 letters, digits, - or _');
    return value;
  };
  function opening(body: Record<string, unknown>) {
    if (trial && body.opensAt !== undefined) {
      const at = Number(body.opensAt);
      need(Number.isSafeInteger(at) && at % 1000 === 0 && Math.abs(at - now()) < 400 * DAY, 'opensAt must be a full second in milliseconds');
      return at;
    }
    // Not a search in the list: some places have two names, and browsers do not agree on one (Kolkata, Calcutta).
    let at = NaN;
    try {
      if (typeof body.zone === 'string') at = midnight(body.zone, yearFor(now()));
    } catch {}
    need(waves().some((w) => w.opensAt === at), 'zone must be a time zone like Europe/Berlin');
    return at;
  }

  const routes: Route[] = [
    ['PUT', /^\/cards\/([^/]+)$/, async ({ params, body }) => {
      const id = cardId(params[0]);
      const card = await body();
      const greeting = { from: text(card.from, 'from', 60), text: text(card.text, 'text', 500) };
      const opensAt = opening(card);
      const added = await store.add({ id, opensAt, sealed: seal(secret, id, opensAt, greeting) });
      if (added === 'taken') throw new HttpError(409, 'This id belongs to another card');
      return { status: added === 'new' ? 201 : 200, body: { id, opensAt } };
    }],
    // Closed or not, always the same answer. The key is what makes the difference.
    ['GET', /^\/cards\/([^/]+)$/, async ({ params }) => {
      const card = await store.get(cardId(params[0]));
      if (!card) throw new HttpError(404, 'No such card');
      return { body: { opensAt: card.opensAt, sealed: card.sealed }, headers: { 'cache-control': FOREVER } };
    }],
    ['GET', /^\/keys\/(\d{1,15})$/, ({ params }) => {
      const opensAt = Number(params[0]);
      need(opensAt % 1000 === 0, 'A wave begins on a full second');
      if (now() < opensAt) {
        // nginx may repeat this no by itself up to the last second before midnight, and not one longer.
        return { status: 403, body: { error: 'Not yet', opensAt }, headers: { 'x-accel-expires': `@${opensAt / 1000 - 1}` } };
      }
      return { body: { key: keyOf(secret, opensAt).toString('base64') }, headers: { 'cache-control': FOREVER } };
    }],
    ['POST', /^\/cards\/([^/]+)\/clinks$/, async ({ params }) => {
      if (!(await store.clink({ id: cardId(params[0]), now: now() }))) throw new HttpError(404, 'No open card with this id');
      return { status: 204 };
    }],
    ['GET', /^\/cards\/([^/]+)\/clinks$/, async ({ params }) => ({ body: { clinks: (await store.clinks(cardId(params[0]))) ?? 0 }, headers: { 'cache-control': 'public, max-age=1' } })],
    // Who will come when: the number of cards per wave is also the forecast of the load.
    ['GET', /^\/world$/, async () => {
      const cards = await store.cardsPerWave();
      return { body: { waves: waves().map((w) => ({ ...w, cards: cards.get(w.opensAt) ?? 0 })) }, headers: { 'cache-control': 'public, max-age=1' } };
    }],
    // Without the database, keys still go out. So an app that has lost it stays in service.
    ['GET', /^\/health$/, () => ({ status: 204 })],
  ];
  return createApi(routes);
}
