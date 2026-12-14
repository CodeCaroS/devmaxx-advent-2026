// A campaign runs while urgent messages are sent. Optionally one worker is killed in between.
// Usage: npm run load -- [apiBase] [providerBase] [users] [urgentCount] [--kill]
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const kill = process.argv.includes('--kill');
const [api = 'http://localhost:8080', provider = 'http://localhost:8208', usersArg = '4000', urgentArg = '300'] = args;
const userCount = Number(usersArg);
const urgentCount = Number(urgentArg);
const runId = Date.now();

const json = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
async function pool<T>(items: T[], width: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < items.length) await fn(items[next++]); }));
}

await json('POST', `${provider}/reset`);
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const quietWindow = { start: clock(Date.now() - 3600_000), end: clock(Date.now() + 3600_000) }; // UTC, around now
const ids = Array.from({ length: userCount }, (_, i) => i);
let quiet = 0;
let invalid = 0;
const invalidUsers: string[] = [];
console.log(`Creating ${userCount} users ...`);
await pool(ids, 50, async (i) => {
  const isInvalid = i % 100 === 7;
  const isQuiet = !isInvalid && i % 50 === 3;
  if (isInvalid) (invalid++, invalidUsers.push(`load-${runId}-${i}`));
  if (isQuiet) quiet++;
  await json('PUT', `${api}/users/load-${runId}-${i}`, {
    timeZone: 'UTC', marketingCapPerDay: 100, deviceToken: `${isInvalid ? 'invalid' : 'tok'}-${i}`, quietHours: isQuiet ? quietWindow : null,
  });
});
quiet++;
await json('PUT', `${api}/users/urgent-${runId}`, { timeZone: 'UTC', deviceToken: 'tok-urgent', quietHours: quietWindow, marketingCapPerDay: 100 }); // urgent must ignore quiet hours

const t0 = performance.now();
const campaign = (await json('POST', `${api}/campaigns`, { dedupeKey: `load-${runId}`, category: 'promo', title: 'Sale', body: 'Today only' })).body;
console.log(`Campaign ${campaign.id} started`);

const urgent: { id: string; key: string; postMs: number }[] = [];
let dedupeHits = 0;
let killed = '';
for (let i = 0; i < urgentCount; i++) {
  if (kill && i === Math.floor(urgentCount / 3)) {
    // Only a container of this compose project: the worker list comes from `compose ps` in this folder.
    const { stdout } = await run('docker', ['compose', 'ps', '-q', 'worker'], { cwd: new URL('..', import.meta.url) });
    const victim = stdout.trim().split('\n')[0];
    await run('docker', ['kill', victim]);
    killed = victim.slice(0, 12);
    console.log(`Killed worker ${killed} (SIGKILL) at urgent #${i}`);
  }
  const body = { dedupeKey: `urgent-${runId}-${i}`, userId: `urgent-${runId}`, category: 'login_code', priority: 'urgent', title: 'Login code', body: String(100000 + i) };
  const t = performance.now();
  const res = await json('POST', `${api}/notifications`, body);
  urgent.push({ id: res.body.id, key: body.dedupeKey, postMs: performance.now() - t });
  if (i % 10 === 0) {
    const again = await json('POST', `${api}/notifications`, body); // client retry with the same key
    if (again.status === 200 && again.body.id === res.body.id) dedupeHits++;
  }
  await sleep(100);
}

// Done when the campaign is fanned out and nothing is due or waiting for a retry. Deferred rows (quiet hours) stay.
let stats: any;
for (let waited = 0; waited < 300; waited++) {
  stats = (await json('GET', `${api}/stats`)).body;
  const c = (await json('GET', `${api}/campaigns/${campaign.id}`)).body;
  if (c.state === 'done' && stats.pending.due === 0 && stats.pending.waitingForRetry === 0) break;
  await sleep(1000);
}
const seconds = (performance.now() - t0) / 1000;

const lat: number[] = [];
let urgentNotSent = 0;
await pool(urgent, 20, async (u) => {
  const n = (await json('GET', `${api}/notifications/${u.id}`)).body;
  if (n.state === 'sent') lat.push(Date.parse(n.sentAt) - Date.parse(n.createdAt));
  else urgentNotSent++;
});
lat.sort((a, b) => a - b);
let disabled = 0;
for (const id of invalidUsers) if ((await json('GET', `${api}/users/${id}`)).body.tokenDisabledAt) disabled++;

const count = (priority: string, state: string) => stats.notifications.find((r: any) => r.priority === priority && r.state === state)?.count ?? 0;
const ps = (await json('GET', `${provider}/stats`)).body;
const camp = (await json('GET', `${api}/campaigns/${campaign.id}`)).body;
const c = camp.notifications as Record<string, number>;
console.log(`\nTotal ${seconds.toFixed(1)} s from campaign start until drained`);
console.log(`Urgent: ${urgent.length} created, sent ${lat.length}, not sent ${urgentNotSent}, resubmits answered with the same id ${dedupeHits}`);
console.log(`Urgent created -> sent: p50 ${pct(lat, 0.5)} ms, p99 ${pct(lat, 0.99)} ms, max ${lat[lat.length - 1]} ms`);
console.log(`Urgent POST /notifications: p50 ${pct(urgent.map((u) => u.postMs).sort((a, b) => a - b), 0.5).toFixed(1)} ms`);
console.log(`Campaign: enqueued ${camp.enqueued}, sent ${c.sent ?? 0}, dropped ${c.dropped ?? 0}, dead ${c.dead ?? 0}, pending ${c.pending ?? 0}`);
console.log(`  expected: ${invalid} invalid tokens (tokens disabled: ${disabled}), ${quiet} users in quiet hours (deferred now: ${stats.pending.deferred})`);
console.log(`Provider: received ${ps.received}, unique ids ${ps.unique}, duplicates ${ps.duplicates}, 500s ${ps.errors}, 429s ${ps.throttled}, lost answers ${ps.lost}, invalid ${ps.invalid}`);
const sentDb = count('urgent', 'sent') + count('marketing', 'sent');
console.log(`Database: sent ${sentDb}, provider unique ${ps.unique}, difference ${ps.unique - sentDb} (accepted by the provider, not recorded as sent)`);
const lostJobs = urgentNotSent + Math.abs((c.pending ?? 0) - quiet); // pending must be exactly the quiet-hours users
console.log(`Unaccounted jobs: ${lostJobs}${killed ? ` (worker ${killed} was killed)` : ''}`);
process.exit(lostJobs === 0 ? 0 : 1);
