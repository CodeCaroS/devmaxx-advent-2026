// Orders come in all the time while you switch off a region. Measures the gap and looks for lost orders at the end.
// Usage: npm run load -- [base] [parallel] [seconds]
import { randomUUID } from 'node:crypto';

const [base = 'http://localhost:8080', parallelArg = '20', secondsArg = '40'] = process.argv.slice(2);
const started = Date.now();
const end = started + Number(secondsArg) * 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const confirmed: string[] = [];
const regions: Record<string, number> = {};
const times: number[] = [];
let last = Date.now();
let gap = 0;
let retries = 0;

await Promise.all(Array.from({ length: Number(parallelArg) }, async () => {
  while (Date.now() < end) {
    const id = randomUUID();
    for (;;) {
      const t = performance.now();
      const res = await fetch(`${base}/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, item: 'book' }), signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (res?.status === 201) {
        const { region } = (await res.json()) as any;
        times.push(performance.now() - t);
        regions[region] = (regions[region] ?? 0) + 1;
        gap = Math.max(gap, Date.now() - last);
        last = Date.now();
        confirmed.push(id);
        break;
      }
      await res?.body?.cancel().catch(() => {});
      retries++;
      if (Date.now() > end + 60_000) throw new Error('No region has taken an order for a minute');
      await sleep(200);
    }
    await sleep(20);
  }
}));
await sleep(1000);
let lost = 0;
const { inCharge } = (await (await fetch(`${base}/status`)).json()) as any;
for (let i = 0; i < confirmed.length; i += 50) {
  await Promise.all(confirmed.slice(i, i + 50).map(async (id) => {
    // A 404 from a copy may just be early; ask a few times.
    for (let n = 0; n < 5; n++) {
      const res = await fetch(`${base}/orders/${id}`).catch(() => null);
      await res?.body?.cancel();
      if (res?.status === 200) return;
      await sleep(200);
    }
    lost++;
  }));
}
times.sort((a, b) => a - b);
console.log(`${confirmed.length} orders confirmed`, regions, `now in charge: ${inCharge}`);
console.log(`p50 ${times[times.length >> 1].toFixed(0)} ms, p99 ${times[Math.floor(times.length * 0.99)].toFixed(0)} ms, ${retries} retries`);
console.log(`Longest time without a confirmed order: ${(gap / 1000).toFixed(1)} s`);
console.log(`Confirmed but lost: ${lost}`);
