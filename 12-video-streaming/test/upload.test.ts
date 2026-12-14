import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Empty, streamUpload, TooLarge, type Sink } from '../src/upload.ts';

function fakeSink() {
  const log: string[] = [];
  const sizes: number[] = [];
  let failAt = Infinity;
  const sink: Sink = {
    put: async (b) => void (log.push('put'), sizes.push(b.length)),
    start: async () => void log.push('start'),
    part: async (n, b) => {
      if (n === failAt) throw new Error('storage down');
      log.push(`part${n}`);
      sizes.push(b.length);
    },
    complete: async () => void log.push('complete'),
    abort: async () => void log.push('abort'),
  };
  return { sink, log, sizes, failOnPart: (n: number) => (failAt = n) };
}
async function* chunks(count: number, size: number) {
  for (let i = 0; i < count; i++) yield Buffer.alloc(size, i);
}

test('a small file is stored with one put, no multipart', async () => {
  const { sink, log } = fakeSink();
  assert.equal(await streamUpload(chunks(3, 10), sink, { maxBytes: 1000, partBytes: 100 }), 30);
  assert.deepEqual(log, ['put']);
});

test('a large file goes up in parts, and no part is much larger than the part size', async () => {
  const { sink, log, sizes } = fakeSink();
  // 1000 chunks of 1 KB = 1 MB through 100 KB parts
  assert.equal(await streamUpload(chunks(1000, 1000), sink, { maxBytes: 5_000_000, partBytes: 100_000 }), 1_000_000);
  assert.equal(log[0], 'start');
  assert.equal(log.at(-1), 'complete');
  assert.ok(Math.max(...sizes) < 100_000 + 1000, `largest part ${Math.max(...sizes)}`);
  assert.equal(sizes.reduce((a, b) => a + b), 1_000_000);
});

test('the source is not read ahead: each chunk is pulled only after the previous part is stored', async () => {
  const { sink, log } = fakeSink();
  const events: string[] = [];
  const slow: Sink = { ...sink, part: async (n, b) => (events.push(`store${n}`), sink.part(n, b)) };
  async function* source() {
    for (let i = 0; i < 6; i++) {
      events.push(`read${i}`);
      yield Buffer.alloc(50);
    }
  }
  await streamUpload(source(), slow, { maxBytes: 1000, partBytes: 100 });
  assert.deepEqual(events.slice(0, 4), ['read0', 'read1', 'store1', 'read2']);
  assert.equal(log.at(-1), 'complete');
});

test('over the limit: TooLarge, the multipart upload is aborted', async () => {
  const { sink, log } = fakeSink();
  await assert.rejects(streamUpload(chunks(100, 1000), sink, { maxBytes: 5000, partBytes: 2000 }), TooLarge);
  assert.equal(log.at(-1), 'abort');
});

test('an empty body is refused', async () => {
  await assert.rejects(streamUpload(chunks(0, 0), fakeSink().sink, { maxBytes: 10, partBytes: 5 }), Empty);
});

test('a storage error or a dropped connection aborts the multipart upload', async () => {
  const a = fakeSink();
  a.failOnPart(2);
  await assert.rejects(streamUpload(chunks(10, 100), a.sink, { maxBytes: 5000, partBytes: 200 }), /storage down/);
  assert.equal(a.log.at(-1), 'abort');

  const b = fakeSink();
  async function* dropped() {
    yield Buffer.alloc(300);
    throw new Error('aborted');
  }
  await assert.rejects(streamUpload(dropped(), b.sink, { maxBytes: 5000, partBytes: 200 }), /aborted/);
  assert.equal(b.log.at(-1), 'abort');
});
