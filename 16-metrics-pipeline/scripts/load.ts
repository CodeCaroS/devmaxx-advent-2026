// Agents on many hosts report every second. An agent keeps its points until the API has accepted them.
// Stop the database in the middle (docker compose stop db, then start) and see that nothing is missing at the end.
// Usage: npm run load -- [base] [hosts] [seconds] [metrics per host]
const [base = 'http://localhost:8080', hostsArg = '300', secondsArg = '30', metricsArg = '10'] = process.argv.slice(2);
const hosts = Number(hostsArg);
const metrics = Number(metricsArg);
const run = Date.now().toString(36);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const status = async () => (await fetch(`${base}/status`).then((r) => (r.ok ? r.json() : null), () => null)) as any;
const before = (await status()).stored.raw as number;
const started = Date.now();
const times: number[] = [];
let accepted = 0;
let refused = 0;
let maxBacklog = 0;

const watch = setInterval(async () => (maxBacklog = Math.max(maxBacklog, (await status())?.backlog ?? 0)), 1000);
await Promise.all(Array.from({ length: hosts }, async (_, h) => {
  await sleep(Math.random() * 1000);
  for (let s = 0; s < Number(secondsArg); s++) {
    const ts = Date.now();
    const points = Array.from({ length: metrics }, (_, m) => ({ metric: `m${m}`, ts, value: Math.random() * 100 }));
    for (;;) {
      const t = performance.now();
      const res = await fetch(`${base}/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: `${run}-${h}`, points }) }).catch(() => null);
      await res?.body?.cancel();
      times.push(performance.now() - t);
      if (res?.status === 202) break;
      refused++;
      await sleep(500);
    }
    accepted += metrics;
    await sleep(Math.max(0, ts + 1000 - Date.now()));
  }
}));
clearInterval(watch);
const sent = Date.now();
let last: any;
while (!(last = await status()) || last.backlog > 0) await sleep(250);
times.sort((a, b) => a - b);
console.log(`Accepted ${accepted} points in ${((sent - started) / 1000).toFixed(1)} s (${Math.round((accepted * 1000) / (sent - started))}/s), ${refused} refused and sent again`);
console.log(`Ingest p50 ${times[Math.floor(times.length / 2)].toFixed(0)} ms, p99 ${times[Math.floor(times.length * 0.99)].toFixed(0)} ms; largest backlog ${maxBacklog} reports, empty ${((Date.now() - sent) / 1000).toFixed(1)} s after the last report`);
const stored = last.stored.raw - before;
const ok = stored === accepted && last.stored.minutes === last.stored.raw && last.stored.hours === last.stored.raw;
console.log(ok ? `OK: ${stored} points stored, rollups agree` : `MISSING: accepted ${accepted}, stored ${stored}, ${JSON.stringify(last.stored)}`);
process.exit(ok ? 0 : 1);
