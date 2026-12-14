// Watches a running crawl and judges it from the outside.
// Usage: docker compose --profile load run --rm load      (needs the stack from `docker compose up`)
// The crawl itself is started by the workers (seed: the fake hub). This script
//   1. samples /status until the first pass is finished (no URL waiting that was never fetched),
//   2. waits until the first conditional request was answered with 304 (recrawl works),
//   3. asks the fake web for its own log of every request and fails if the delay or concurrency rule was broken.
const status = process.env.STATUS_URL ?? 'http://localhost:8080';
const fake = process.env.FAKE_URL ?? 'http://fake-web';
const budget = Number(process.env.PAGE_BUDGET ?? 45);
const timeoutS = Number(process.argv[2] ?? 300);

const get = async (url: string) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json() as Promise<any>;
};
// A sample may fail while somebody stops the database on purpose; the next one tries again.
const sample = () => get(`${status}/status`).catch((error) => (console.log('status unavailable:', error.message), null));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

console.log('Waiting for the first fetched page ...');
let s: any;
for (let i = 0; i < 60; i++) {
  s = await get(`${status}/status`).catch(() => null);
  if (s?.pagesFetched > 0) break;
  await sleep(1000);
}
if (!s?.pagesFetched) throw new Error('the crawler fetched nothing within 60 s');

const started = performance.now();
const startPages = s.pagesFetched;
let peak = 0;
let quiet = 0;
let drainedAt = 0;
let drainedPages = 0;
while (performance.now() - started < timeoutS * 1000) {
  s = (await sample()) ?? s;
  peak = Math.max(peak, s.pagesPerSecond);
  const t = ((performance.now() - started) / 1000).toFixed(0).padStart(4);
  console.log(`t=${t}s pages=${s.pagesFetched} (${s.pagesPerSecond}/s) queue new=${s.queue.new} hosts busy=${s.hosts.busy} backing off=${s.hosts.backingOff}`);
  quiet = s.queue.new === 0 ? quiet + 1 : 0; // hosts stay busy afterwards: recrawl never stops
  if (quiet >= 2) {
    drainedAt ||= performance.now();
    drainedPages = s.pagesFetched;
    break;
  }
  await sleep(2000);
}
if (!drainedAt) throw new Error(`the first pass did not finish within ${timeoutS} s`);
const firstPassS = (drainedAt - started) / 1000;
console.log(`\nFirst pass finished: ${drainedPages} pages, average ${((drainedPages - startPages) / firstPassS).toFixed(1)} pages/s over ${firstPassS.toFixed(0)} s, peak ${peak}/s (10 s window)`);

for (let i = 0; i < 60 && s.notModified === 0; i++) {
  await sleep(2000);
  s = (await sample()) ?? s;
}
console.log(`Recrawl: ${s.notModified} pages answered 304 to a conditional request, ${s.bodiesStored} bodies stored, ${s.duplicates} duplicates`);

const report = await get(`${fake}/__report`);
console.log('\nThe fake web saw:', JSON.stringify({ ...report, violationExamples: undefined, closestToTheLimit: undefined }));
console.log('Closest to the limit (smallest gap above the required delay):', JSON.stringify(report.closestToTheLimit));

const look = async (host: string) => (await get(`${status}/hosts?host=${encodeURIComponent(`http://${host}.web.test`)}`))[0];
console.log('\nSpecial hosts:');
for (const h of ['trap', 'limited', 'big', 'bomb', 'loopback', 'private', 'metadata', 'h003', 'h013', 'h023', 'h033', 'h043', 'h053', 'h063', 'h073', 'h083']) {
  const r = await look(h);
  console.log(`  ${h.padEnd(9)} ${r ? `robots=${r.robots} known=${r.known} fetched=${r.fetched} queued=${r.queued} failures=${r.failures}` : 'not discovered'}`);
}

const problems: string[] = [];
for (const [rule, count] of Object.entries(report.violations as Record<string, number>)) if (count > 0) problems.push(`${rule}: ${count}`);
const trap = await look('trap');
if (!trap || trap.known > budget + 5) problems.push(`trap host known URLs ${trap?.known} > budget ${budget}`);
if (report.maxInflightOnAnyHost > 1) problems.push(`concurrency ${report.maxInflightOnAnyHost} on one host`);
if (problems.length) {
  console.error('\nFAILED:', problems.join('; '), '\n', report.violationExamples);
  process.exit(1);
}
console.log('\nOK: no host was asked too early or twice at the same time, in', report.requests, 'requests to', report.hostsSeen, 'hosts.');
