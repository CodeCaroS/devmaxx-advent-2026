import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Job } from '../src/queue.ts';
import { backoffMs, createWorker } from '../src/worker.ts';

const job = (id: string, handler = 'ok'): Job => ({ id, key: null, handler, payload: {}, attempt: 1, maxAttempts: 5 });
function fakeQueue(waiting: Job[]) {
  const log: string[] = [];
  let lost: string[] = [];
  return {
    log,
    lose: (...ids: string[]) => void (lost = ids),
    claim: async (_w: string, limit: number) => waiting.splice(0, limit),
    heartbeat: async (jobs: Job[]) => new Set(jobs.map((j) => j.id).filter((id) => !lost.includes(id))),
    done: async (j: Job) => (log.push(`done ${j.id}`), true),
    failed: async (j: Job, error: string) => void log.push(`failed ${j.id}: ${error}`),
  };
}

test('takes no more than it can work on, reports results, knows only its handlers', async () => {
  const queue = fakeQueue([job('1'), job('2', 'bad'), job('3', 'none'), job('4')]);
  const worker = createWorker(queue, { ok: async () => {}, bad: async () => { throw new Error('no'); } }, { name: 'w', concurrency: 3, leaseMs: 1000 });
  await worker.claim();
  assert.equal(worker.running(), 3);
  assert.equal(await worker.claim(), false, 'full');
  await worker.idle();
  assert.deepEqual(queue.log.sort(), ['done 1', 'failed 2: no', 'failed 3: Unknown handler none']);
  await worker.claim();
  await worker.idle();
  assert.ok(queue.log.includes('done 4'));
});

test('a lost lease stops the job, and its result is not reported', async () => {
  const queue = fakeQueue([job('1', 'long'), job('2', 'long')]);
  let release = () => {};
  const long = (_p: object, { signal }: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
    const before = release;
    release = () => (before(), resolve());
  });
  const worker = createWorker(queue, { long }, { name: 'w', concurrency: 5, leaseMs: 1000 });
  await worker.claim();
  queue.lose('1');
  await worker.heartbeat();
  release();
  await worker.idle();
  assert.deepEqual(queue.log, ['done 2']);
});

test('the database is silent: the job stops when its lease is over, not before', async () => {
  const queue = fakeQueue([job('1', 'long')]);
  const began = performance.now();
  let stoppedAfter = 0;
  const long = (_p: object, { signal }: { signal: AbortSignal }) => new Promise<void>((_, reject) => {
    signal.addEventListener('abort', () => ((stoppedAfter = performance.now() - began), reject(signal.reason)));
  });
  const worker = createWorker(queue, { long }, { name: 'w', concurrency: 5, leaseMs: 300 });
  await worker.claim();
  await new Promise((r) => setTimeout(r, 150));
  await worker.heartbeat();
  queue.heartbeat = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(worker.heartbeat());
  await worker.idle();
  assert.ok(stoppedAfter > 400 && stoppedAfter < 800, `${stoppedAfter}`);
  assert.deepEqual([queue.log, worker.running()], [[], 0]);
});

test('waiting times grow, stay within an hour and are spread', () => {
  assert.equal(backoffMs(1, () => 1), 1000);
  assert.equal(backoffMs(1, () => 0), 500);
  assert.equal(backoffMs(4, () => 1), 8000);
  assert.equal(backoffMs(50, () => 1), 3_600_000);
});
