// Christmas Eve: scanners unload everything at once in the wrong order, while everybody refreshes.
// Usage: npm run load -- [base] [packages] [customers asking at the same time]
const [base = 'http://localhost:8080', packagesArg = '50000', customersArg = '200'] = process.argv.slice(2);
const packages = Number(packagesArg);
const run = Date.now().toString(36);
const json = { 'content-type': 'application/json' };
const at = (sorted: number[], q: number) => Math.round(sorted[Math.floor(sorted.length * q)] ?? 0);
const id = (i: number) => `${run}-${i}`;
const steps = ['picked_up', 'in_transit', 'in_transit', 'out_for_delivery', 'delivered'];
const now = Date.now();
const scans = Array.from({ length: packages * 5 }, (_, i) => {
  const [pkg, step] = [Math.floor(i / 5), i % 5];
  return { id: `${id(pkg)}-${step}`, package: id(pkg), status: steps[step], place: `Hub ${pkg % 90}`, at: new Date(now - (5 - step) * 3_600_000).toISOString() };
}).filter((_, i) => i % 10 !== 9); // every second package is not delivered yet
for (let i = scans.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [scans[i], scans[j]] = [scans[j], scans[i]];
}

let unloading = true;
const seen: Record<string, number> = {};
const times: number[] = [];
async function customer() {
  // Half of the questions are about the own package again and again, as people do.
  const mine = Math.floor(Math.random() * packages);
  let etag = '';
  for (let i = 0; unloading; i++) {
    const own = i % 2 === 0;
    const started = performance.now();
    const res = await fetch(`${base}/packages/${id(own ? mine : Math.floor(Math.random() * packages))}`, { headers: own && etag ? { 'if-none-match': etag } : {} }).catch(() => null);
    await res?.arrayBuffer();
    times.push(performance.now() - started);
    if (own && res?.ok) etag = res.headers.get('etag') ?? '';
    const kind = res ? String(res.status) : 'error';
    seen[kind] = (seen[kind] ?? 0) + 1;
  }
}
const batches: object[][] = [];
for (let i = 0; i < scans.length; i += 500) batches.push([...scans.slice(i, i + 500), ...scans.slice(Math.max(0, i - 25), i)]); // 5 % sent twice
const batchTimes: number[] = [];
let added = 0;
async function scanner() {
  for (let batch; (batch = batches.pop()); ) {
    const started = performance.now();
    for (;;) {
      const res = await fetch(`${base}/scans`, { method: 'POST', headers: json, body: JSON.stringify({ scans: batch }) }).catch(() => null);
      if (res?.ok) {
        added += ((await res.json()) as { added: number }).added;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    batchTimes.push(performance.now() - started);
  }
}
const started = Date.now();
const customers = Array.from({ length: Number(customersArg) }, customer);
await Promise.all(Array.from({ length: 10 }, scanner));
const seconds = (Date.now() - started) / 1000;
unloading = false;
await Promise.all(customers);
for (const list of [times, batchTimes]) list.sort((a, b) => a - b);
console.log(`${scans.length} scans in ${seconds.toFixed(1)} s (${Math.round(scans.length / seconds)}/s), batch of 525: p50 ${at(batchTimes, 0.5)} ms, p99 ${at(batchTimes, 0.99)} ms`);
console.log(`Meanwhile ${times.length} questions (${Math.round(times.length / seconds)}/s): p50 ${at(times, 0.5)} ms, p99 ${at(times, 0.99)} ms ${JSON.stringify(seen)}`);
await new Promise((resolve) => setTimeout(resolve, 2500)); // answers in nginx are up to 2 seconds old
let wrong = 0;
for (let i = 0; i < 2000; i += 50) {
  await Promise.all(Array.from({ length: 50 }, async (_, k) => {
    const n = Math.floor(Math.random() * packages) || k;
    const view = (await (await fetch(`${base}/packages/${id(n)}`)).json()) as any;
    const delivered = n % 2 === 0;
    if (view.status !== (delivered ? 'delivered' : 'out_for_delivery') || view.history.length !== (delivered ? 5 : 4)) wrong++;
  }));
}
console.log(`2000 packages checked, ${wrong} wrong; ${added} of ${scans.length} scans stored once`);
if (wrong || added !== scans.length) throw new Error('Mistakes found');
console.log('OK');
