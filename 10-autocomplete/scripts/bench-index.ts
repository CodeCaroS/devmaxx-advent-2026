// Measures the prefix index without a database: build time, event-loop lag during the build,
// memory, and lookup latency, for several values of `scan` and for a naive filter-and-sort.
// Usage: npm run bench -- [terms]
import { buildIndex } from '../src/prefix-index.ts';
import { withLoopLag } from '../src/suggest.ts';
import { queryKey } from '../src/text.ts';
import { generateTerms } from './terms.ts';

const count = Number(process.argv[2] ?? 200_000);
const entries = generateTerms(count).filter((t) => t.hits >= 5).map((t) => ({ term: t.term, score: t.hits }));
console.log(`${count} generated terms, ${entries.length} with at least 5 searches (these are indexed)`);

// What people type: popular terms, every prefix length.
const rand = (() => {
  let s = 12345;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
})();
const prefixes: string[] = [];
for (let i = 0; i < 20_000; i++) {
  const term = entries[Math.floor(entries.length * rand() ** 3)].term;
  prefixes.push(queryKey(term.slice(0, 1 + Math.floor(rand() * term.length))));
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
function timeLookups(lookup: (p: string) => string[]) {
  for (const p of prefixes.slice(0, 2000)) lookup(p); // warm-up
  const times = prefixes.map((p) => {
    const t = performance.now();
    lookup(p);
    return (performance.now() - t) * 1000;
  });
  times.sort((a, b) => a - b);
  return `p50 ${percentile(times, 0.5).toFixed(1)} us, p99 ${percentile(times, 0.99).toFixed(1)} us, max ${times.at(-1)!.toFixed(0)} us`;
}
const heapMb = () => {
  globalThis.gc?.();
  globalThis.gc?.();
  return process.memoryUsage().heapUsed / 1048576;
};

const baseline = heapMb();
let index: Awaited<ReturnType<typeof buildIndex>> | null = null;
for (const scan of [1, 64, 512, Infinity]) {
  index = null;
  const built = await withLoopLag(() => buildIndex(entries, { scan }));
  index = built.result;
  const after = heapMb();
  console.log(
    `scan ${String(scan).padEnd(8)} build ${index.info.buildMs.toFixed(0)} ms, longest event-loop stall ${built.maxLagMs.toFixed(1)} ms, ` +
      `+${(after - baseline).toFixed(1)} MB heap, ${index.info.keys} keys, ${index.info.lists} stored lists, lookups ${timeLookups(index.lookup)}`,
  );
}

// Baseline: no index structure at all, filter every term and sort the matches.
const folded = entries.map((e) => ({ key: queryKey(e.term), term: e.term, score: e.score }));
console.log(`naive filter+sort                     lookups ${timeLookups((p) => folded.filter((f) => f.key.startsWith(p)).sort((a, b) => b.score - a.score).slice(0, 10).map((f) => f.term))}`);

// The same build in one piece, to show what the slicing is worth.
const t0 = performance.now();
const { maxLagMs } = await withLoopLag(async () => {
  await Promise.resolve();
  await buildIndex(entries, { budgetMs: Infinity });
});
console.log(`build without yielding: ${(performance.now() - t0).toFixed(0)} ms, longest event-loop stall ${maxLagMs.toFixed(1)} ms`);
