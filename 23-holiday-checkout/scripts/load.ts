// 9:00 in the morning. The provider becomes slow after a third of the time and recovers after the rush.
// Usage: npm run load -- [shop] [provider] [seconds] [orders per second at the peak]
import { randomUUID } from 'node:crypto';

const [shop = 'http://localhost:8080', provider = 'http://localhost:8223', secondsArg = '24', peakArg = '600'] = process.argv.slice(2);
const seconds = Number(secondsArg);
const peak = Number(peakArg);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = { 'content-type': 'application/json' };
const get = (url: string) => fetch(url).then((r) => r.json() as any);
const mode = (delayMs: number) => fetch(`${provider}/mode`, { method: 'PUT', headers: json, body: JSON.stringify({ delayMs, failRate: 0 }) });
const at = (sorted: number[], q: number) => Math.round(sorted[Math.floor(sorted.length * q)] ?? 0);

const sku = `sled-${Date.now().toString(36)}`;
const stock = Math.round(peak * seconds * 0.5);
await fetch(`${shop}/admin/products/${sku}`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'Sled', priceCents: 4900, stock }) });
const reportBefore = await get(`${provider}/report`);
const statsBefore = await get(`${shop}/stats`);
await mode(100);

const phases = { fast: [] as number[], slow: [] as number[] };
const seen: Record<string, number> = {};
let slow = false;
async function customer() {
  const key = randomUUID();
  const body = JSON.stringify({ sku, quantity: 1, card: Math.random() < 0.03 ? 'tok_declined' : 'tok_visa' });
  const phase = slow ? phases.slow : phases.fast;
  const started = performance.now();
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = await fetch(`${shop}/orders`, { method: 'POST', headers: { ...json, 'idempotency-key': key }, body }).then(async (r) => (await r.arrayBuffer(), r.status)).catch(() => 0);
    seen[status] = (seen[status] ?? 0) + 1;
    if (status === 202 || status === 200 || status === 409) return phase.push(performance.now() - started);
    await sleep(500 + Math.random() * 1000);
  }
  seen['gave up'] = (seen['gave up'] ?? 0) + 1;
}

const customers: Promise<unknown>[] = [];
const start = Date.now();
let sent = 0;
for (let t = 0; (t = (Date.now() - start) / 1000) < seconds; await sleep(10)) {
  if (!slow && t > seconds / 3) {
    slow = true;
    await mode(6000);
    console.log(`Provider needs 6 s per payment from now on. ${JSON.stringify((await get(`${shop}/stats`)).orders)}`);
  }
  // Full rush from the first second, slowly getting less.
  const due = peak * (t - (t * t) / (2 * seconds) * 0.5);
  for (; sent < due; sent++) customers.push(customer());
}
await Promise.all(customers);
const rush = await get(`${shop}/stats`);
console.log(`Rush over: ${sent} customers, answers ${JSON.stringify(seen)}`);
for (const [name, times] of Object.entries(phases)) {
  times.sort((a, b) => a - b);
  console.log(`Answer to the customer, provider ${name}: p50 ${at(times, 0.5)} ms, p99 ${at(times, 0.99)} ms`);
}
console.log(`Waiting for their payment: ${rush.orders.reserved ?? 0}`);
await mode(100);
const recovered = Date.now();
let stats = rush;
while ((stats.orders.reserved ?? 0) > 0) {
  if (Date.now() - recovered > 120_000) throw new Error('Orders stay open');
  await sleep(300);
  stats = await get(`${shop}/stats`);
}
console.log(`All orders settled ${((Date.now() - recovered) / 1000).toFixed(1)} s after the provider recovered`);
await sleep(1100); // the product list is cached for a second
const left = (await get(`${shop}/products`)).products.find((p: any) => p.sku === sku).stock;
const paid = stats.orders.paid - (statsBefore.orders.paid ?? 0);
const report = await get(`${provider}/report`);
const collected = report.collected - reportBefore.collected;
console.log(`Stock ${stock} = ${paid} paid + ${left} left. Provider collected money ${collected / 4900} times.`);
if (paid + left !== stock || collected !== paid * 4900) throw new Error('Books do not match');
console.log('OK');
