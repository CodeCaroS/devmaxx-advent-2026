// Several replicas make IDs in parallel; every ID must be new. Optionally replicas are killed and restarted meanwhile.
// Usage: npm run load -- [base] [seconds] [parallel] [--chaos]
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { decode } from '../src/snowflake.ts';

const args = process.argv.slice(2);
const chaos = args.includes('--chaos');
const [base = 'http://localhost:8080', secondsText = '20', parallelText = '16'] = args.filter((a) => !a.startsWith('--'));
const deadline = performance.now() + Number(secondsText) * 1000;
const parallel = Number(parallelText);

const seen = new Set<string>();
let duplicates = 0;
const note = (id: string) => (seen.has(id) ? duplicates++ : seen.add(id));
const errors = new Map<string, number>();
const fail = (key: string) => errors.set(key, (errors.get(key) ?? 0) + 1);
const workersSeen = new Set<number>();
let batchIds = 0;
let wrongWorker = 0;

async function idWorker() {
  while (performance.now() < deadline) {
    try {
      const res = await fetch(`${base}/ids?count=1000`, { method: 'POST' });
      if (!res.ok) {
        fail(`ids ${res.status}`);
        await res.arrayBuffer();
        await sleep(50);
        continue;
      }
      const { worker, ids } = (await res.json()) as { worker: number; ids: string[] };
      workersSeen.add(worker);
      if (decode(BigInt(ids[0])).worker !== worker) wrongWorker++;
      for (const id of ids) note(id);
      batchIds += ids.length;
    } catch {
      fail('ids connection error');
      await sleep(50);
    }
  }
}

const acked = new Map<string, string[]>(); // channel -> IDs the service confirmed with 201
const run = Date.now().toString(36); // channels of earlier runs stay in the databases
const channels = ['alpha', 'beta', 'gamma', 'delta'].map((name) => `${name}-${run}`);
async function messageWriter(n: number) {
  while (performance.now() < deadline) {
    const channel = channels[n % channels.length];
    try {
      const res = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, author: `user${Math.floor(Math.random() * 50)}`, body: 'load' }),
      });
      if (res.status !== 201) {
        fail(`messages ${res.status}`);
        await res.arrayBuffer();
        await sleep(50);
        continue;
      }
      const { id } = (await res.json()) as { id: string };
      note(id);
      (acked.get(channel) ?? acked.set(channel, []).get(channel)!).push(id);
    } catch {
      fail('messages connection error');
      await sleep(50);
    }
  }
}

// Containers of this compose project only: `docker compose ps` runs in this folder and lists its own `app` replicas.
let kills = 0;
async function chaosMonkey() {
  while (performance.now() < deadline - 3000) {
    await sleep(3000);
    const containers = execFileSync('docker', ['compose', 'ps', '-q', 'app'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const target = containers[Math.floor(Math.random() * containers.length)];
    if (!target) continue;
    const hard = kills++ % 2 === 0;
    execFileSync('docker', hard ? ['kill', target] : ['stop', '-t', '5', target], { stdio: 'ignore' });
    console.log(`  ${hard ? 'killed (SIGKILL)' : 'stopped (SIGTERM)'} ${target.slice(0, 12)}`);
    await sleep(1000);
    try {
      execFileSync('docker', ['start', target], { stdio: 'ignore' }); // the restart policy may have been faster
    } catch {}
  }
}

const started = performance.now();
console.log(`${parallelText} ID clients and ${Math.ceil(parallel / 2)} message writers for ${secondsText} s${chaos ? ', killing replicas' : ''}`);
await Promise.all([
  ...Array.from({ length: parallel }, idWorker),
  ...Array.from({ length: Math.ceil(parallel / 2) }, (_, n) => messageWriter(n)),
  chaos ? chaosMonkey() : Promise.resolve(),
]);
const seconds = (performance.now() - started) / 1000;
const messageCount = [...acked.values()].reduce((sum, ids) => sum + ids.length, 0);
console.log(`${(batchIds + messageCount).toLocaleString('en')} IDs in ${seconds.toFixed(1)} s (${Math.round((batchIds + messageCount) / seconds).toLocaleString('en')}/s through HTTP, rough), ${messageCount} messages acknowledged`);
console.log(`duplicates: ${duplicates}, batches whose first ID names another worker than the response: ${wrongWorker}`);
console.log(`errors: ${errors.size ? [...errors].map(([k, n]) => `${k} x${n}`).join(', ') : 'none'}`);

// Read every channel back page by page: nothing acknowledged may be missing, order must be strictly descending.
await sleep(1500);
let missing = 0;
let unacknowledged = 0;
let unordered = 0;
for (const channel of channels) {
  const stored: string[] = [];
  let cursor = '';
  for (;;) {
    const res = await fetch(`${base}/channels/${channel}/messages?limit=100${cursor}`);
    if (!res.ok) throw new Error(`read back failed: ${res.status}`);
    const page = (await res.json()) as { messages: { id: string }[]; next: string | null };
    stored.push(...page.messages.map((m) => m.id));
    if (!page.next) break;
    cursor = `&before=${page.next}`;
  }
  for (let i = 1; i < stored.length; i++) if (BigInt(stored[i]) >= BigInt(stored[i - 1])) unordered++;
  const storedSet = new Set(stored);
  const ack = acked.get(channel) ?? [];
  missing += ack.filter((id) => !storedSet.has(id)).length;
  unacknowledged += stored.length - ack.length;
  for (const id of stored) workersSeen.add(decode(BigInt(id)).worker);
}
console.log(`read back: acknowledged but missing ${missing}, stored but never acknowledged (answer lost to a kill) ${unacknowledged}, out of order ${unordered}`);
console.log(`worker numbers seen: ${workersSeen.size} (${kills} replicas were stopped or killed)`);
process.exit(duplicates || missing || unordered || wrongWorker ? 1 : 0);
