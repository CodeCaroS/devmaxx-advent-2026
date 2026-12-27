// New Year's Eve: many people search, and many of them want the same few hotels.
// Usage: npm run load -- [base] [hotels] [seconds] [people at the same time]
import { randomUUID } from 'node:crypto';
import { addDays } from '../src/dates.ts';

const [base = 'http://localhost:8080', hotelsArg = '500', secondsArg = '20', peopleArg = '150'] = process.argv.slice(2);
const json = { 'content-type': 'application/json' };
const post = (path: string, body: object, headers = {}) => fetch(base + path, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
const at = (sorted: number[], q: number) => Math.round(sorted[Math.floor(sorted.length * q)] ?? 0);
const run = Date.now().toString(36);
const cities = Array.from({ length: 5 }, (_, i) => `City-${run}-${i}`);

let next = 0;
const popular: number[] = [];
await Promise.all(Array.from({ length: 10 }, async () => {
  for (let i; (i = next++) < Number(hotelsArg); ) {
    const roomTypes = ['Single', 'Double', 'Family'].map((name, k) => ({ name, guests: [1, 2, 4][k], rooms: 10 + ((i * 7) % 40), priceCents: 6000 + ((i * 37) % 200) * 100 + k * 3000 }));
    const res = await post('/admin/hotels', { name: `Hotel ${i}`, city: cities[i % 5], roomTypes });
    if (!res.ok) throw new Error(await res.text());
    if (i < 5) popular.push(((await res.json()) as any).roomTypeIds[1]);
  }
}));
console.log(`${hotelsArg} hotels ready`);

const today = new Date().toISOString().slice(0, 10);
const eve = addDays(today, 60);
const times = { search: [] as number[], book: [] as number[] };
const seen: Record<string, number> = {};
const end = Date.now() + Number(secondsArg) * 1000;
async function timed(kind: 'search' | 'book', request: () => Promise<Response>) {
  const started = performance.now();
  const res = await request().catch(() => null);
  const body = res?.headers.get('content-type')?.includes('json') ? ((await res.json()) as any) : null;
  times[kind].push(performance.now() - started);
  const name = `${kind} ${res?.status ?? 'error'}`;
  seen[name] = (seen[name] ?? 0) + 1;
  return { status: res?.status, body };
}
async function person() {
  while (Date.now() < end) {
    const crowd = Math.random() < 0.5; // half of them want to go away at the turn of the year
    const from = addDays(eve, crowd ? Math.floor(Math.random() * 3) : Math.floor(Math.random() * 200));
    const to = addDays(from, 1 + Math.floor(Math.random() * 7));
    let offers: any[] = [];
    for (let i = 0; i < 4; i++) offers = (await timed('search', () => fetch(`${base}/search?city=${cities[Math.floor(Math.random() * 5)]}&from=${from}&to=${to}&guests=${1 + Math.floor(Math.random() * 4)}`))).body?.rooms ?? [];
    const roomTypeId = crowd ? popular[Math.floor(Math.random() * popular.length)] : offers[Math.floor(Math.random() * offers.length)]?.roomTypeId;
    if (!roomTypeId) continue;
    const { status, body } = await timed('book', () => post('/bookings', { roomTypeId, from, to }, { 'idempotency-key': randomUUID() }));
    if (status !== 201) continue;
    const then = Math.random();
    if (then < 0.7) await post(`/bookings/${body.id}/confirm`, {});
    else if (then < 0.9) await post(`/bookings/${body.id}/cancel`, {});
  }
}
await Promise.all(Array.from({ length: Number(peopleArg) }, person));
for (const [kind, list] of Object.entries(times)) {
  list.sort((a, b) => a - b);
  console.log(`${kind}: ${Math.round(list.length / Number(secondsArg))}/s, p50 ${at(list, 0.5)} ms, p99 ${at(list, 0.99)} ms`);
}
console.log(JSON.stringify(seen));
const { wrongNights } = (await (await fetch(`${base}/admin/audit`)).json()) as { wrongNights: number };
console.log(`Nights with a wrong count: ${wrongNights}`);
if (wrongNights) throw new Error('The books are wrong');
console.log('OK');
