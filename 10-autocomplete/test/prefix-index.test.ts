import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIndex, type Entry } from '../src/prefix-index.ts';
import { queryKey, searchKeys } from '../src/text.ts';
import { generateTerms } from '../scripts/terms.ts';

/** The slow, obviously correct version: filter everything, sort everything. */
function naive(entries: Entry[], keys: string[][], prefix: string, k: number) {
  return entries
    .map((e, i) => ({ e, i }))
    .filter(({ i }) => keys[i].some((key) => key.startsWith(prefix)))
    .sort((a, b) => b.e.score - a.e.score || a.i - b.i)
    .slice(0, k)
    .map(({ e }) => e.term);
}

test('top terms by score, for every prefix, equal the naive filter-and-sort', async () => {
  const entries = generateTerms(6000, 7).map((t) => ({ term: t.term, score: t.hits }));
  entries.push({ term: 'münchen', score: 5e9 }, { term: 'muenster', score: 4e9 }, { term: 'straße', score: 3e9 });
  const keys = entries.map((e) => searchKeys(e.term));
  const reference = (prefix: string) => naive(entries, keys, prefix, 10);
  // Different `scan` values change only where lists are stored, never the answer.
  for (const scan of [0, 1, 5, 64, Infinity]) {
    const index = await buildIndex(entries, { scan });
    const prefixes = new Set<string>(['m', 'mu', 'mun', 'mue', 'muen', 'str', 'stra', 'zzz', 'berlin ', 'wetter m']);
    for (const e of entries.filter((_, i) => i % 300 === 0)) for (let n = 1; n <= e.term.length; n++) prefixes.add(queryKey(e.term.slice(0, n)));
    for (const prefix of prefixes) assert.deepEqual(index.lookup(prefix), reference(prefix), `scan ${scan}, prefix "${prefix}"`);
  }
});

test('umlaut terms appear once even when both spellings match the prefix', async () => {
  const index = await buildIndex([
    { term: 'münchen', score: 9 },
    { term: 'mutter', score: 5 },
    { term: 'muenster', score: 1 },
  ], { scan: 0 });
  assert.deepEqual(index.lookup('mu'), ['münchen', 'mutter', 'muenster']);
  assert.deepEqual(index.lookup('muen'), ['münchen', 'muenster']);
  assert.deepEqual(index.lookup('munc'), ['münchen']);
});

test('ties are broken by order, and the answer is the same on every build', async () => {
  const entries = ['b', 'a', 'c'].map((term) => ({ term: `x ${term}`, score: 1 }));
  const first = (await buildIndex(entries)).lookup('x');
  assert.deepEqual(first, ['x b', 'x a', 'x c']);
  assert.deepEqual((await buildIndex(entries)).lookup('x'), first);
});

test('an empty index answers with nothing', async () => {
  const index = await buildIndex([]);
  assert.deepEqual(index.lookup('a'), []);
  assert.deepEqual(index.lookup(''), []);
});

test('the build gives the event loop turns', async () => {
  const entries = generateTerms(30_000, 3).map((t) => ({ term: t.term, score: t.hits }));
  let turns = 0;
  const tick = setInterval(() => turns++, 1);
  const stalls: number[] = [];
  let last = performance.now();
  const watch = setInterval(() => {
    const now = performance.now();
    stalls.push(now - last);
    last = now;
  }, 1);
  await buildIndex(entries, { budgetMs: 2 });
  clearInterval(tick);
  clearInterval(watch);
  assert.ok(turns > 5, `timers ran ${turns} times during the build`);
  // Generous bound for shared CI machines; the bench script reports the real number.
  assert.ok(Math.max(...stalls) < 150, `longest stall ${Math.max(...stalls)} ms`);
});
