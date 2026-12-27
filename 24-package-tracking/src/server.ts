import { readFileSync } from 'node:fs';
import { createApi, need } from './http.ts';
import { createLoader } from './loader.ts';
import type { NewScan, Store } from './store.ts';
import { askAgainSeconds, STATUSES, type Status } from './view.ts';

const ID = /^[\w-]{4,40}$/;
const page = (name: string, type: string) => {
  const body = readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  return () => ({ body, headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'max-age=300', 'content-security-policy': "default-src 'self'", 'x-content-type-options': 'nosniff' } });
};

function toScan(value: any): NewScan {
  need(value && typeof value === 'object', 'A scan must be an object');
  need(typeof value.id === 'string' && ID.test(value.id) && typeof value.package === 'string' && ID.test(value.package), 'id and package: 4 to 40 letters or digits');
  need(STATUSES.includes(value.status as Status), `status must be one of ${STATUSES.join(', ')}`);
  need(typeof value.place === 'string' && value.place.length <= 100 && !value.place.includes('\0'), 'place required');
  need(typeof value.at === 'string' && /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(value.at) && !Number.isNaN(Date.parse(value.at)), 'at must be a time with zone');
  return { id: value.id, package: value.package, status: value.status, place: value.place, at: new Date(value.at) };
}

export function createApp(store: Store) {
  const load = createLoader(store.find);
  return createApi(
    [
      ['GET', /^\/$/, page('index.html', 'text/html')],
      ['GET', /^\/page\.js$/, page('page.js', 'text/javascript')],
      ['GET', /^\/health$/, async () => (await store.ping(), { body: { ok: true } })],
      ['POST', /^\/scans$/, async ({ body }) => {
        const { scans } = await body();
        need(Array.isArray(scans) && scans.length >= 1 && scans.length <= 1000, 'scans: 1 to 1000');
        return { body: { added: await store.add(scans.map(toScan)) } };
      }],
      ['GET', /^\/packages\/([\w-]{4,40})$/, async ({ params, headers }) => {
        const found = await load(params[0]);
        // For nginx: good for 2 seconds. Unknown packages too, or guessing numbers would be a way to overload us.
        const cache = { 'x-accel-expires': '2', 'cache-control': 'no-cache' };
        if (!found) return { status: 404, body: { error: 'No such package yet' }, headers: cache };
        const etag = `"${found.version}"`;
        if (headers['if-none-match'] === etag) return { status: 304, headers: { ...cache, etag } };
        return { body: { package: params[0], ...found.view, askAgainSeconds: askAgainSeconds(found.view.status) }, headers: { ...cache, etag } };
      }],
    ],
    512 * 1024,
  );
}
