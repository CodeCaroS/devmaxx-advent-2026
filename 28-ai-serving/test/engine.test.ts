import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, type EngineOptions, type Job } from '../src/engine.ts';
import { createMemory } from '../src/memory.ts';
import { createAnswer, tokenize } from '../src/model.ts';

const words = (n: number, name = 'w') => Array.from({ length: n }, (_, i) => ` ${name}${i}`);
/** What the model answers if nothing gets in the way. */
function expected(prompt: string[], maxTokens: number) {
  const answer = createAnswer(prompt);
  return Array.from({ length: Math.min(answer.length, maxTokens) }, (_, i) => answer.at(i));
}
function start(options: EngineOptions = {}) {
  const engine = createEngine(options);
  let now = 0;
  const add = (id: string, prompt: string[], over: Partial<Job> = {}) => {
    const r = { prompt, maxTokens: 50, text: [] as string[], times: [] as number[], end: null as string | null, ...over };
    engine.add({ id, prompt, maxTokens: r.maxTokens, ...over, onToken: (t) => (r.text.push(t), r.times.push(now)), onEnd: (e) => (r.end = e) });
    return r;
  };
  const step = () => {
    const s = engine.step();
    if (!s) return false;
    now += s.ms;
    s.deliver();
    return true;
  };
  return { engine, add, step, finish: () => { while (step()); return now; } };
}

test('every answer is complete and right, however many run together', () => {
  const { add, finish, engine } = start();
  const all = Array.from({ length: 200 }, (_, i) => add(`${i}`, words(1 + (i * 37) % 700, `p${i % 50}x`), { maxTokens: 1 + (i * 13) % 400, owner: `${i % 7}` }));
  finish();
  for (const r of all) {
    assert.deepEqual(r.text, expected(r.prompt, r.maxTokens));
    assert.equal(r.end, createAnswer(r.prompt).length <= r.maxTokens ? 'stop' : 'length');
  }
  assert.deepEqual(engine.status(), { waiting: 0, running: 0, memory: 0 });
});

test('memory far too small: answers are pushed back, but none is lost, wrong or stuck', () => {
  const { add, finish, engine } = start({ blocks: 40, blockSize: 8 });
  const all = Array.from({ length: 60 }, (_, i) => add(`${i}`, words(5 + (i * 11) % 60, `p${i}x`), { maxTokens: 200 }));
  finish();
  for (const r of all) assert.deepEqual(r.text, expected(r.prompt, 200));
  assert.ok(engine.count.pushedBack > 0);
  assert.equal(engine.status().memory, 0);
});

test('forty answers together take hardly longer than one', () => {
  const alone = start();
  alone.add('0', words(20, 'a'));
  const one = alone.finish();
  const together = start();
  for (let i = 0; i < 40; i++) together.add(`${i}`, words(20, `p${i}x`));
  assert.ok(together.finish() < one * 2.5);
});

test('a very long question does not stop the answers of others', () => {
  const longest = (options: EngineOptions) => {
    const { add, step, finish } = start(options);
    const r = add('talking', words(20));
    for (let i = 0; i < 5; i++) step();
    add('long', words(8000, 'l'));
    finish();
    return Math.max(...r.times.slice(1).map((t, i) => t - r.times[i]));
  };
  assert.ok(longest({}) <= 62);
  assert.ok(longest({ chunks: false }) > 800);
});

test('the beginning is read once: same instructions for all, same conversation for one', () => {
  const { add, finish, engine } = start();
  const system = words(320, 's');
  const ask = (id: string, owner: string, rest: string[]) => {
    const before = engine.count.reused;
    const r = add(id, [...system, ...rest], { shared: 320, owner });
    finish();
    return { r, reused: engine.count.reused - before };
  };
  const question = words(160, 'q');
  const first = ask('1', 'ann', question);
  assert.equal(first.reused, 0);
  assert.equal(ask('2', 'bob', question).reused, 320, 'bob learns nothing about the questions of ann');
  assert.equal(ask('3', 'ann', [...question, ...first.r.text, ...words(10, 'more')]).reused, Math.floor((320 + 160 + first.r.text.length - 1) / 16) * 16);
});

test('somebody leaves: the place is free at once, also in the queue', () => {
  const { engine, add, step, finish } = start({ maxRunning: 1 });
  const [a, b, c] = ['a', 'b', 'c'].map((id) => add(id, words(20, id)));
  step();
  engine.cancel('a');
  engine.cancel('b');
  engine.cancel('unknown');
  finish();
  assert.deepEqual([a.text.length, b.text.length, c.end !== null], [1, 0, true]);
  assert.equal(engine.status().memory, 0);
});

test('an answer goes on where another GPU stopped', () => {
  const prompt = words(100);
  const all = expected(prompt, 300) as string[];
  for (const cut of [0, 1, 17, all.length - 1]) {
    const { add, finish } = start();
    const r = add('x', prompt, { given: all.slice(0, cut), maxTokens: 300 });
    finish();
    assert.deepEqual([...all.slice(0, cut), ...r.text], all, `after ${cut}`);
  }
});

test('memory: the longest unused goes first, and the end of a conversation before its beginning', () => {
  const memory = createMemory({ blocks: 3, blockSize: 1 });
  const names = memory.names(['a', 'b'], 0, 'ann');
  const list = names.map((name) => { const b = memory.take()!; memory.name(b, name); return b; });
  memory.release(list);
  assert.equal(memory.find(names), 2);
  memory.take();
  memory.take();
  assert.equal(memory.find(names), 1);
  assert.ok(memory.reuse(names[0]));
  assert.equal(memory.take(), null);
});

test('words come back as they were', () => {
  for (const text of ['Hallo du', ' a\n b  c', 'Übung']) assert.equal(tokenize(text).join(''), text);
});
