import { createHash } from 'node:crypto';

export interface Question {
  id: string;
  /** Questions with the same value want the same GPU, because it still remembers the beginning. */
  conversation: string;
  system: string;
  prompt: string;
  maxTokens: number;
  owner: string;
}
export type Piece = { text: string } | { end: 'stop' | 'length' };
interface Gpu {
  url: string;
  /** null: does not answer. */
  status: { waiting: number; running: number; memory: number } | null;
  /** Sent since the last status, so that a burst does not all go to the same place. */
  recent: number;
}
/** No GPU has room. Said at once, not after a minute of waiting. */
export class Busy extends Error {}

const weight = (conversation: string, url: string) => createHash('sha256').update(`${conversation} ${url}`).digest().readUInt32LE(0);

/** Chooses a GPU for each question and carries on elsewhere when one fails. */
export function createPool(urls: string[], { silenceMs = 2000, maxWaiting = 16, pollMs = 100 } = {}) {
  const gpus: Gpu[] = urls.map((url) => ({ url, status: null, recent: 0 }));
  async function look(gpu: Gpu) {
    const counted = gpu.recent;
    gpu.status = await fetch(`${gpu.url}/status`, { signal: AbortSignal.timeout(1000) }).then((r) => (r.ok ? (r.json() as any) : null)).catch(() => null);
    gpu.recent -= counted;
  }
  let timer: NodeJS.Timeout;
  const first = Promise.all(gpus.map(look));
  let stopped = false;
  void (async () => {
    await first;
    while (!stopped) {
      await new Promise((resolve) => (timer = setTimeout(resolve, pollMs)));
      await Promise.all(gpus.map(look));
    }
  })();

  const queue = (gpu: Gpu) => gpu.status!.waiting + gpu.recent;
  /** The favourite of this conversation, unless others are clearly less busy: then reading everything anew is faster. */
  function choose(conversation: string, except: Set<Gpu>) {
    const able = gpus.filter((g) => g.status && !except.has(g) && queue(g) < maxWaiting);
    if (!able.length) return null;
    const load = (g: Gpu) => queue(g) * 4 + g.status!.running;
    const calmest = able.reduce((a, b) => (load(b) < load(a) ? b : a));
    const favourite = able.reduce((a, b) => (weight(conversation, b.url) > weight(conversation, a.url) ? b : a));
    return load(favourite) <= load(calmest) + 16 ? favourite : calmest;
  }

  async function* read(gpu: Gpu, question: Question, given: string[], gone: AbortSignal): AsyncGenerator<Piece> {
    const silent = new AbortController();
    let timer = setTimeout(() => silent.abort(new Error('silent')), silenceMs);
    try {
      const res = await fetch(`${gpu.url}/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...question, id: `${question.id}-${given.length}`, given }),
        signal: AbortSignal.any([gone, silent.signal]),
      });
      if (!res.ok) throw new Error(`${res.status}`);
      let rest = '';
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        clearTimeout(timer);
        timer = setTimeout(() => silent.abort(new Error('silent')), silenceMs);
        const lines = (rest + chunk).split('\n');
        rest = lines.pop()!;
        for (const line of lines) {
          const piece = JSON.parse(line);
          if ('text' in piece || 'end' in piece) yield piece;
        }
      }
    } finally {
      clearTimeout(timer);
      silent.abort(); // whatever the reason for stopping: the GPU must not go on writing for nobody
    }
  }

  return {
    ready: first,
    status: () => gpus.map(({ url, status }) => ({ url, status })),
    /** The words of the answer. If a GPU fails in the middle, the next one gets what is written already and goes on. */
    async *answer(question: Question, gone: AbortSignal): AsyncGenerator<Piece> {
      const given: string[] = [];
      const failed = new Set<Gpu>();
      for (;;) {
        const gpu = choose(question.conversation, failed);
        if (!gpu) throw new Busy();
        gpu.recent++;
        try {
          for await (const piece of read(gpu, question, given, gone)) {
            yield piece;
            if ('end' in piece) return;
            given.push(piece.text);
          }
        } catch (error) {
          if (gone.aborted) return;
          console.error(`${gpu.url}: ${(error as Error).message}, ${given.length} words so far`);
        }
        failed.add(gpu); // broken off without an end: not this one again for this question
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
export type Pool = ReturnType<typeof createPool>;
