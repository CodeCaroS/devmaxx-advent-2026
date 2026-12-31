import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { EngineOptions } from '../src/engine.ts';
import { createGpu } from '../src/gpu.ts';
import { createAnswer, tokenize } from '../src/model.ts';
import { createPool } from '../src/pool.ts';
import { createApp, SYSTEM } from '../src/server.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => unknown, ms = 5000) {
  for (const end = Date.now() + ms; !(await check()); await sleep(10)) if (Date.now() > end) throw new Error('Timed out waiting');
}
async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => (server.closeAllConnections(), server.close()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function start(t: TestContext, gpuCount = 2, options: EngineOptions & { maxWaiting?: number } = {}, pooling = {}) {
  const gpus = await Promise.all(Array.from({ length: gpuCount }, async () => {
    const gpu = createGpu(options);
    t.after(() => gpu.stop());
    const url = await listen(t, gpu.server);
    return { ...gpu, url, status: async () => (await (await fetch(`${url}/status`)).json()) as any };
  }));
  const pool = createPool(gpus.map((g) => g.url), { pollMs: 10, silenceMs: 1000, ...pooling });
  t.after(() => pool.stop());
  await pool.ready;
  const base = await listen(t, createApp(pool));
  const ask = (messages: string[], { user = 'ann', conversation = 'c1', signal, ...more }: { user?: string; conversation?: string; signal?: AbortSignal; maxTokens?: number } = {}) =>
    fetch(`${base}/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': user }, body: JSON.stringify({ messages, conversation, ...more }), signal });
  return { gpus, pool, base, ask };
}
async function read(res: Response, onWord = (_n: number) => {}) {
  let text = '';
  let end: string | undefined;
  let rest = '';
  let n = 0;
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    const events = (rest + chunk).split('\n\n');
    rest = events.pop()!;
    for (const e of events) {
      const piece = JSON.parse(e.slice('data: '.length));
      if (piece.end) end = piece.end;
      else {
        text += piece.text;
        onWord(++n);
      }
    }
  }
  return { text, end };
}
function expected(question: string) {
  const answer = createAnswer(tokenize(SYSTEM + `\nMensch: ${question}\nAssistent:`));
  let text = '';
  for (let i = 0; i < answer.length; i++) text += answer.at(i);
  return text;
}
const quiet = (t: TestContext) => {
  const before = console.error;
  console.error = () => {};
  t.after(() => void (console.error = before));
};

test('words arrive one by one, and the answer is right', async (t) => {
  const { ask } = await start(t);
  const res = await ask(['Schneit es?']);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const times: number[] = [];
  const { text, end } = await read(res, () => times.push(performance.now()));
  assert.deepEqual([text, end], [expected('Schneit es?'), 'stop']);
  assert.ok(times.at(-1)! - times[0] > times.length * 5, 'not all at the end');
});

test('a GPU dies in the middle of an answer: another one finishes it, not a word is missing or double', async (t) => {
  quiet(t);
  const { ask, gpus } = await start(t, 3);
  const questions = Array.from({ length: 12 }, (_, i) => `Frage ${i}`);
  let words = 0;
  let killed = false;
  const answers = await Promise.all(questions.map(async (q, i) =>
    read(await ask([q], { user: `u${i}`, conversation: `c${i}` }), () => {
      if (++words < 100 || killed) return;
      killed = true;
      void (async () => {
        const busiest = (await Promise.all(gpus.map(async (g) => ({ g, n: (await g.status()).running })))).sort((a, b) => b.n - a.n)[0];
        assert.ok(busiest.n > 0);
        busiest.g.server.closeAllConnections();
        busiest.g.server.close();
      })();
    })));
  answers.forEach((a, i) => assert.equal(a.text, expected(questions[i])));
  assert.ok(killed);
});

test('a GPU that hangs without a word is noticed', async (t) => {
  quiet(t);
  const { createServer } = await import('node:http');
  const frozen = createServer((req, res) => {
    if (req.url === '/status') res.end('{"waiting":0,"running":0,"memory":0}');
    else res.writeHead(200).flushHeaders();
  });
  const good = createGpu();
  t.after(() => good.stop());
  const pool = createPool([await listen(t, frozen), await listen(t, good.server)], { silenceMs: 200, pollMs: 10 });
  t.after(() => pool.stop());
  await pool.ready;
  for (let i = 0; i < 6; i++) {
    let text = '';
    for await (const p of pool.answer({ id: `${i}`, conversation: `c${i}`, system: SYSTEM, prompt: '\nMensch: Hallo\nAssistent:', maxTokens: 1000, owner: 'a' }, new AbortController().signal)) if ('text' in p) text += p.text;
    assert.equal(text, expected('Hallo'));
  }
});

test('somebody closes the page: the GPU stops writing', async (t) => {
  const { ask, gpus } = await start(t, 1);
  const leaving = new AbortController();
  const res = await ask(['Erzähl mir viel'], { signal: leaving.signal });
  await assert.rejects(read(res, (n) => n === 3 && leaving.abort()), { name: 'AbortError' });
  await until(async () => (await gpus[0].status()).running === 0);
  const { steps } = await gpus[0].status();
  await sleep(100);
  assert.equal((await gpus[0].status()).steps, steps);
  assert.ok(steps < 20);
  assert.equal((await read(await ask(['Bist du noch da?']))).end, 'stop', 'and the person may ask again');
});

test('a conversation stays with its GPU, different ones spread', async (t) => {
  const { ask, gpus } = await start(t, 3);
  const first = await read(await ask(['Eins'], { conversation: 'same', maxTokens: 20 }));
  const before = await Promise.all(gpus.map((g) => g.status()));
  await read(await ask(['Eins', first.text, 'Zwei'], { conversation: 'same', maxTokens: 20 }));
  const after = await Promise.all(gpus.map((g) => g.status()));
  assert.equal(after.filter((s, i) => s.steps !== before[i].steps).length, 1);
  assert.ok(after.some((s, i) => s.reused > before[i].reused));
  await Promise.all(Array.from({ length: 30 }, async (_, i) => read(await ask(['Hallo'], { user: `u${i}`, maxTokens: 5 }))));
  for (const g of gpus) assert.ok((await g.status()).steps > 0);
});

test('too many at once: a quick no instead of a long wait; one person cannot take all places', async (t) => {
  const { ask } = await start(t, 1, { maxRunning: 2 }, { maxWaiting: 4 });
  const began = performance.now();
  const waited: number[] = [];
  const statuses = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const res = await ask(['Hallo'], { user: `u${i}`, maxTokens: 30 });
    if (res.status === 503) waited.push(performance.now() - began);
    await res.text();
    return res.status;
  }));
  assert.deepEqual([...new Set(statuses)].sort(), [200, 503]);
  assert.ok(Math.max(...waited) < 1000);
  const mine = await Promise.all(Array.from({ length: 5 }, async () => { const r = await ask(['Hallo'], { maxTokens: 10 }); await r.text(); return r.status; }));
  assert.deepEqual(mine.sort(), [200, 200, 429, 429, 429]);
});

test('HTTP: bad input', async (t) => {
  const { ask, base } = await start(t, 1);
  for (const [messages, more] of [[[], {}], [['a', 'b'], {}], [[' '], {}], [[5], {}], [['a'], { maxTokens: 0 }], [['a'], { maxTokens: 1001 }], [['a'], { user: 'a b' }], [['a'], { conversation: '' }], [['a '.repeat(7000)], {}]] as [any, any][]) {
    assert.equal((await ask(messages, more)).status, 400, JSON.stringify([messages, more]).slice(0, 80));
  }
  assert.equal((await fetch(base)).status, 200);
});
