import { searchKeys } from './text.ts';

export type Entry = { term: string; score: number };

export type PrefixIndex = {
  /** The best terms that start with the (already folded) prefix, best first. */
  lookup(prefix: string): string[];
  info: { terms: number; keys: number; lists: number; buildMs: number };
};

export type BuildOptions = {
  k?: number;
  /** Prefixes with at most this many keys are answered by a scan; longer ones have a stored list. */
  scan?: number;
  /** Longest stretch of work before the build gives the event loop a turn. */
  budgetMs?: number;
};

export const EMPTY_INDEX: PrefixIndex = { lookup: () => [], info: { terms: 0, keys: 0, lists: 0, buildMs: 0 } };

type Pair = { key: string; id: number };

const compare = (a: Pair, b: Pair) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id - b.id);
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Merge sort whose runs and merges give the event loop a turn now and then (Array.sort cannot pause). */
async function sortInSlices(items: Pair[], breathe: () => Promise<void>): Promise<Pair[]> {
  const RUN = 4096;
  let runs: Pair[][] = [];
  for (let i = 0; i < items.length; i += RUN) {
    runs.push(items.slice(i, i + RUN).sort(compare));
    await breathe();
  }
  while (runs.length > 1) {
    const merged: Pair[][] = [];
    for (let r = 0; r < runs.length; r += 2) {
      const a = runs[r];
      const b = runs[r + 1];
      if (!b) {
        merged.push(a);
        continue;
      }
      const out = new Array<Pair>(a.length + b.length);
      let i = 0;
      let j = 0;
      for (let n = 0; n < out.length; n++) {
        out[n] = j >= b.length || (i < a.length && compare(a[i], b[j]) <= 0) ? a[i++] : b[j++];
        if ((n & 2047) === 0) await breathe();
      }
      merged.push(out);
    }
    runs = merged;
  }
  return runs[0] ?? [];
}

/**
 * Sorted key array plus stored top-k lists for the prefixes that match many keys.
 * - A prefix is a binary-search range [lo, hi) in the sorted keys.
 * - Wide ranges (more than `scan` keys) have their top k computed here, once, in one pass.
 * - Narrow ranges are scanned on request: at most `scan` keys, no sorting, no allocation worth mentioning.
 * Compared with a list on every trie node this stores lists only where a scan would be slow.
 */
export async function buildIndex(entries: Entry[], { k = 10, scan = 64, budgetMs = 4 }: BuildOptions = {}): Promise<PrefixIndex> {
  const started = performance.now();
  let sliceStart = started;
  const breathe = async () => {
    if (performance.now() - sliceStart < budgetMs) return;
    await nextTurn();
    sliceStart = performance.now();
  };

  const terms = entries.map((e) => e.term);
  const scores = Float64Array.from(entries, (e) => e.score);
  const pairs: Pair[] = [];
  for (let id = 0; id < terms.length; id++) {
    for (const key of searchKeys(terms[id])) pairs.push({ key, id });
    if ((id & 255) === 0) await breathe();
  }
  const sorted = await sortInSlices(pairs, breathe);
  const keys = new Array<string>(sorted.length);
  const ids = new Int32Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    keys[i] = sorted[i].key;
    ids[i] = sorted[i].id;
    if ((i & 1023) === 0) await breathe();
  }

  const better = (a: number, b: number) => scores[a] > scores[b] || (scores[a] === scores[b] && a < b);
  /** Best k distinct terms among keys[lo..hi). A term with two spellings can appear twice in a range. */
  function best(lo: number, hi: number): number[] {
    const top: number[] = [];
    for (let i = lo; i < hi; i++) {
      const id = ids[i];
      if (top.length === k && !better(id, top[k - 1])) continue;
      if (top.includes(id)) continue;
      let at = top.length;
      if (at < k) top.push(id);
      else {
        at = k - 1;
        top[at] = id;
      }
      for (; at > 0 && better(top[at], top[at - 1]); at--) [top[at], top[at - 1]] = [top[at - 1], top[at]];
    }
    return top;
  }

  // Walk the implicit trie: split a wide range by the next character, descend only into wide children.
  const offsets = new Map<string, number>();
  const pool: number[] = [];
  const stack = keys.length > 0 ? [{ lo: 0, hi: keys.length, depth: 0 }] : [];
  while (stack.length > 0) {
    const { lo, hi, depth } = stack.pop()!;
    offsets.set(keys[lo].slice(0, depth), pool.length); // depth 0: the empty prefix, the overall favourites
    const top = best(lo, hi);
    pool.push(top.length, ...top);
    let runStart = lo;
    for (let i = lo + 1; i <= hi; i++) {
      if (i < hi && keys[i].charCodeAt(depth) === keys[runStart].charCodeAt(depth)) continue;
      // Keys that end exactly at this depth sort first and form a run without a next character.
      if (i - runStart > scan && keys[runStart].length > depth) stack.push({ lo: runStart, hi: i, depth: depth + 1 });
      runStart = i;
    }
    await breathe();
  }
  const lists = Int32Array.from(pool);

  const lowerBound = (text: string) => {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (keys[mid] < text) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  return {
    lookup(prefix) {
      const lo = lowerBound(prefix);
      const hi = lowerBound(prefix + '\uffff'); // normalise() removes noncharacters, so no key sorts above this
      if (hi - lo === 0) return [];
      if (hi - lo <= scan) return best(lo, hi).map((id) => terms[id]);
      const at = offsets.get(prefix);
      if (at === undefined) return best(lo, hi).map((id) => terms[id]); // every wide range has a list; this only keeps a wrong index slow instead of wrong
      const out: string[] = [];
      for (let n = 0; n < lists[at]; n++) out.push(terms[lists[at + 1 + n]]);
      return out;
    },
    info: { terms: terms.length, keys: keys.length, lists: offsets.size, buildMs: performance.now() - started },
  };
}
