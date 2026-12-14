// Typing users: each virtual user types a term key by key and asks for suggestions after every key,
// then submits it. The page debounces by 60 ms; typing slower than that means one request per key.
// Usage: npm run load -- [base] [users] [seconds] [keystrokeMs]
import { queryKey, searchKeys } from '../src/text.ts';
import { generateTerms } from './terms.ts';

const [base = 'http://localhost:8080', usersArg = '100', secondsArg = '20', keyArg = '120'] = process.argv.slice(2);
const users = Number(usersArg);
const seconds = Number(secondsArg);
const keystrokeMs = Number(keyArg);

// The same generator as the seed, so users type terms that exist. Popular terms are typed far more often (assumption).
const terms = generateTerms(200_000).map((t) => t.term);
const pickTerm = () => terms[Math.floor(terms.length * Math.random() ** 3)];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Sample = { ms: number; length: number; cache: string; ok: boolean };
const samples: Sample[] = [];
let submitted = 0;
let wrong = 0;
const deadline = performance.now() + seconds * 1000;

async function typist() {
  while (performance.now() < deadline) {
    const term = pickTerm();
    for (let n = 1; n <= term.length && performance.now() < deadline; n++) {
      const typed = term.slice(0, n);
      const t = performance.now();
      try {
        const res = await fetch(`${base}/api/suggest?q=${encodeURIComponent(typed)}`);
        const body = res.ok ? await res.json() : await res.arrayBuffer();
        samples.push({ ms: performance.now() - t, length: n, cache: res.headers.get('x-cache-status') ?? '-', ok: res.ok });
        // Every suggestion must start with what was typed, in one of its spellings.
        if (res.ok && body.suggestions.some((s: string) => !searchKeys(s).some((key) => key.startsWith(queryKey(typed))))) wrong++;
      } catch {
        samples.push({ ms: performance.now() - t, length: n, cache: 'error', ok: false });
      }
      await sleep(keystrokeMs * (0.6 + Math.random() * 0.8));
    }
    await sleep(300);
    await fetch(`${base}/api/searches`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: term }) }).catch(() => {});
    submitted++;
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: users }, (_, i) => sleep(Math.random() * 1000 + i).then(typist)));
const elapsed = (performance.now() - started) / 1000;

const line = (name: string, list: Sample[]) => {
  if (list.length === 0) return `${name.padEnd(22)} none`;
  const ms = list.map((s) => s.ms).sort((a, b) => a - b);
  const at = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))].toFixed(1);
  return `${name.padEnd(22)} n ${String(list.length).padStart(6)}  p50 ${at(0.5).padStart(6)} ms  p95 ${at(0.95).padStart(6)} ms  p99 ${at(0.99).padStart(6)} ms  max ${ms.at(-1)!.toFixed(1).padStart(6)} ms`;
};
console.log(`${users} typing users, ${keystrokeMs} ms per key, ${elapsed.toFixed(0)} s: ${samples.length} requests (${Math.round(samples.length / elapsed)}/s), ${submitted} searches submitted`);
console.log(`not 200: ${samples.filter((s) => !s.ok).length}, suspicious suggestions: ${wrong}`);
console.log(line('all keystrokes', samples));
console.log(line('prefix 1 to 3 chars', samples.filter((s) => s.length <= 3)));
console.log(line('prefix 4 or more', samples.filter((s) => s.length > 3)));
for (const status of ['HIT', 'MISS', 'STALE', 'UPDATING', 'EXPIRED', '-']) {
  const list = samples.filter((s) => s.cache === status);
  if (list.length > 0) console.log(line(`nginx ${status}`, list));
}

// Index size, memory and build time per replica (nginx picks the replica, so ask a few times).
const seen = new Map<string, unknown>();
for (let i = 0; i < 60; i++) {
  const stats = await (await fetch(`${base}/stats`)).json();
  seen.set(stats.host, stats);
  await sleep(50);
}
for (const stats of seen.values() as Iterable<any>) {
  const b = stats.lastBuild;
  console.log(`replica: ${b?.terms} terms, ${b?.keys} keys, ${b?.lists} lists, build ${b?.ms.toFixed(0)} ms (longest event-loop stall ${b?.maxLagMs.toFixed(1)} ms), handling in the app p50 ${stats.suggestHandlingMs.p50} ms, p99 ${stats.suggestHandlingMs.p99} ms, heap ${(stats.memory.heapUsed / 1048576).toFixed(0)} MB, rss ${(stats.memory.rss / 1048576).toFixed(0)} MB`);
}
