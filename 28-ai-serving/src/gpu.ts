import { setTimeout as sleep } from 'node:timers/promises';
import { createEngine, type EngineOptions } from './engine.ts';
import { createApi, HttpError, need } from './http.ts';
import { tokenize } from './model.ts';

/** One GPU as a service. Only the gateways talk to it. */
export function createGpu({ maxWaiting = 32, ...options }: EngineOptions & { maxWaiting?: number } = {}) {
  const engine = createEngine(options);
  let wake = () => {};
  let stopping = false;
  const working = (async () => {
    // Time is kept by the clock, not by the pauses: those always take a little longer than asked for.
    let free = 0;
    while (!stopping) {
      const step = engine.step();
      if (!step) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      free = Math.max(free, performance.now() - 50) + step.ms;
      await sleep(Math.max(0, free - performance.now()));
      step.deliver();
    }
  })();

  const server = createApi([
    ['GET', /^\/status$/, () => ({ body: { ...engine.status(), ...engine.count } })],
    // One line of JSON per word, and a line without a word now and then, so that silence means that something is broken.
    ['POST', /^\/generate$/, async ({ body, res }) => {
      const { id, system, prompt, given, maxTokens, owner } = (await body()) as { id: string; system: string; prompt: string; given: string[]; maxTokens: number; owner: string };
      const shared = tokenize(system);
      const tokens = [...shared, ...tokenize(prompt)];
      need(engine.fits(tokens.length, maxTokens), 'Too long for this GPU');
      if (res.destroyed) return;
      if (engine.status().waiting >= maxWaiting) throw new HttpError(429, 'Queue is full');
      const line = (value: object) => void res.write(`${JSON.stringify(value)}\n`);
      const alive = setInterval(() => line({}), 500);
      res.on('close', () => {
        clearInterval(alive);
        engine.cancel(id);
      });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).flushHeaders();
      engine.add({
        id, prompt: tokens, given, maxTokens, shared: shared.length, owner,
        onToken: (text) => line({ text }),
        onEnd(reason) {
          line({ end: reason });
          res.end();
        },
      });
      wake();
    }],
  ], 1024 * 1024);
  return {
    server,
    async stop() {
      stopping = true;
      wake();
      await working;
    },
  };
}
