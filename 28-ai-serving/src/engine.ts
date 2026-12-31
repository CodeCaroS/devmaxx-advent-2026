import { createMemory, type Block } from './memory.ts';
import { createAnswer } from './model.ts';

export interface Job {
  id: string;
  prompt: string[];
  /** Words already written elsewhere. The answer goes on after them. */
  given?: string[];
  maxTokens: number;
  /** So many tokens at the start are the same for everybody (the instructions of the assistant). */
  shared?: number;
  owner?: string;
  onToken(text: string): void;
  onEnd(reason: 'stop' | 'length'): void;
}
export interface EngineOptions {
  /** GPU memory: blocks of blockSize tokens. */
  blocks?: number;
  blockSize?: number;
  maxRunning?: number;
  /** Most tokens in one step. Small: answers flow evenly. Large: long questions are read faster. */
  maxStepTokens?: number;
  /** false: a group starts together, and the next group waits until the last of them is done. */
  refill?: boolean;
  /** false: a long question is read in one go, and everybody else waits. */
  chunks?: boolean;
  caching?: boolean;
}
interface Running {
  job: Job;
  tokens: string[];
  answer: ReturnType<typeof createAnswer>;
  /** So many tokens are in memory. */
  read: number;
  blocks: Block[];
  names: string[];
}

/** Made up, but in the order of size of a small model on one large card. */
export const COST = { step: 10, token: 0.1 };

/**
 * One GPU. Each step moves all running answers on by one word, together. That is the trick: a step for fifty
 * answers takes hardly longer than a step for one. Knows no clock: a step says how long it takes.
 */
export function createEngine({ blocks = 2048, blockSize = 16, maxRunning = 64, maxStepTokens = 512, refill = true, chunks = true, caching = true }: EngineOptions = {}) {
  const memory = createMemory({ blocks, blockSize, caching });
  const waiting: Job[] = [];
  const running: Running[] = []; // in the order in which they came in
  const count = { steps: 0, computed: 0, reused: 0, pushedBack: 0 };
  const blocksFor = (tokens: number) => Math.ceil(tokens / blockSize);

  function admit() {
    if (!refill && running.length) return;
    while (waiting.length && running.length < maxRunning) {
      const job = waiting[0];
      const tokens = [...job.prompt, ...(job.given ?? [])];
      // The last token has to be read in any case: the next word comes out of it.
      const names = memory.names(tokens.slice(0, -1), job.shared ?? 0, job.owner ?? '');
      const found = names.slice(0, memory.find(names));
      const needed = blocksFor(tokens.length + 1) - found.length;
      // A few blocks stay free, or the newcomer would push back somebody at the next word.
      const reserve = running.length ? Math.ceil(blocks / 50) : 0;
      if (memory.free() - memory.idleAmong(found) < needed + reserve) return; // strictly in turn, so a long question is not overtaken for ever
      waiting.shift();
      const own = found.map((name) => memory.reuse(name));
      for (let i = 0; i < needed; i++) own.push(memory.take()!);
      count.reused += found.length * blockSize;
      running.push({ job, tokens, answer: createAnswer(job.prompt), read: found.length * blockSize, blocks: own, names: found });
    }
  }
  function leave(r: Running) {
    running.splice(running.indexOf(r), 1);
    memory.release(r.blocks);
  }
  /** Memory is full: the last one in gives everything back and starts again later. What was written stays valid. */
  function pushBack(r: Running) {
    leave(r);
    count.pushedBack++;
    waiting.unshift({ ...r.job, given: r.tokens.slice(r.job.prompt.length) });
  }

  return {
    count,
    fits: (promptTokens: number, maxTokens: number) => blocksFor(promptTokens + maxTokens) <= blocks,
    add: (job: Job) => void waiting.push(job),
    /** The person has gone. Every further word would be wasted. */
    cancel(id: string) {
      const at = waiting.findIndex((job) => job.id === id);
      if (at >= 0) waiting.splice(at, 1);
      const r = running.find((x) => x.job.id === id);
      if (r) leave(r);
    },
    status: () => ({ waiting: waiting.length, running: running.length, memory: memory.used() / blocks }),
    /** Does one step. Returns how long it takes and what to hand out afterwards, or null if there is nothing to do. */
    step(): { ms: number; deliver(): void } | null {
      admit();
      if (!running.length) return null;
      // Answers that are being written come first, one token each. Reading questions gets the rest.
      const work = new Map<Running, number>();
      let left = maxStepTokens;
      for (const r of [...running]) {
        if (!running.includes(r) || r.read !== r.tokens.length - 1) continue;
        while (running.includes(r) && r.blocks.length * blockSize < r.tokens.length) {
          const block = memory.take();
          if (block) r.blocks.push(block);
          else {
            const last = running.at(-1)!;
            work.delete(last) && left++;
            pushBack(last);
          }
        }
        if (running.includes(r)) work.set(r, 1), left--;
      }
      for (const r of running) {
        if (work.has(r)) continue;
        const open = r.tokens.length - r.read;
        const n = chunks ? Math.min(open, left) : open;
        if (n <= 0) continue;
        work.set(r, n);
        left -= n;
      }

      let total = 0;
      const out: (() => void)[] = [];
      for (const [r, n] of work) {
        total += n;
        r.read += n;
        const parent = r.names.at(-1) ?? '';
        const fresh = memory.names(r.tokens.slice(0, r.read), r.job.shared ?? 0, r.job.owner ?? '', { index: r.names.length, parent });
        for (const name of fresh) {
          memory.name(r.blocks[r.names.length], name);
          r.names.push(name);
        }
        if (r.read < r.tokens.length) continue;
        const written = r.tokens.length - r.job.prompt.length;
        const word = written < r.job.maxTokens ? r.answer.at(written) : null;
        if (word !== null) {
          r.tokens.push(word);
          out.push(() => r.job.onToken(word));
        }
        const end = r.answer.at(written + 1) === null ? 'stop' : written + 1 >= r.job.maxTokens ? 'length' : null;
        if (!end) continue;
        leave(r);
        out.push(() => r.job.onEnd(end));
      }
      count.steps++;
      count.computed += total;
      return { ms: COST.step + total * COST.token, deliver: () => out.forEach((f) => f()) };
    },
  };
}
export type Engine = ReturnType<typeof createEngine>;
