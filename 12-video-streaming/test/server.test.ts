import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Db, Video } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import type { Storage } from '../src/storage.ts';

async function start(t: { after(fn: () => void): void }, options: { maxBytes?: number; maxUploads?: number; hold?: Promise<void> } = {}) {
  const videos = new Map<string, Video>();
  const objects = new Map<string, number>();
  const log: string[] = [];
  const db = {
    find: async (id: string) => videos.get(id) ?? null,
    create: async (id: string, title: string) =>
      void videos.set(id, { id, title, status: 'processing', reason: null, createdAt: new Date(), durationSeconds: null, readyAttempt: null, renditions: null }),
  } as unknown as Db;
  const storage = {
    sink: (_b: string, key: string) => {
      let size = 0;
      return {
        put: async (b: Buffer) => void objects.set(key, b.length),
        start: async () => void log.push('start'),
        part: async (_n: number, b: Buffer) => {
          await options.hold;
          size += b.length;
        },
        complete: async () => void objects.set(key, size),
        abort: async () => void log.push('abort'),
      };
    },
    remove: async (_b: string, key: string) => void objects.delete(key),
  } as unknown as Storage;
  const server = createApp({ db, storage, maxBytes: options.maxBytes ?? 1000, partBytes: 100, maxUploads: options.maxUploads ?? 2 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.closeAllConnections() ?? server.close());
  return { db, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, videos, objects, log };
}
const post = (base: string, body: BodyInit, query = '') => fetch(`${base}/api/videos${query}`, { method: 'POST', body, duplex: 'half' } as RequestInit);

test('an upload is stored, a row and a job are created, the answer is 202 with the status URL', async (t) => {
  const { base, videos, objects } = await start(t);
  const res = await post(base, Buffer.alloc(450), '?title=%07Premiere%20night');
  assert.equal(res.status, 202);
  const { id, statusUrl, watchUrl } = await res.json();
  assert.equal(statusUrl, `/api/videos/${id}`);
  assert.equal(watchUrl, `/watch/${id}`);
  assert.equal(objects.get(id), 450);
  assert.equal(videos.get(id)!.title, 'Premiere night', 'control characters are dropped from the title');
});

test('a declared size over the limit is refused before any byte is stored', async (t) => {
  const { base, objects } = await start(t);
  const res = await post(base, Buffer.alloc(1001));
  assert.equal(res.status, 413);
  assert.equal(objects.size, 0);
});

test('chunked upload without a length: refused once the limit is crossed, multipart aborted, no row', async (t) => {
  const { base, videos, log } = await start(t);
  let sent = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 5)); // a real client is not infinitely fast
      if (sent++ < 20) controller.enqueue(new Uint8Array(300));
      else controller.close();
    },
  });
  const res = await post(base, stream);
  assert.equal(res.status, 413);
  assert.equal(log.at(-1), 'abort');
  assert.equal(videos.size, 0);
});

test('an empty upload is a 400', async (t) => {
  const { base } = await start(t);
  assert.equal((await post(base, Buffer.alloc(0))).status, 400);
});

test('more parallel uploads than allowed get 503 with Retry-After', async (t) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const { base } = await start(t, { maxUploads: 1, hold });
  const first = post(base, Buffer.alloc(300)); // holds the only slot while its first part waits
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = await post(base, Buffer.alloc(10));
  assert.equal(second.status, 503);
  assert.equal(second.headers.get('retry-after'), '5');
  release();
  assert.equal((await first).status, 202);
});

test('status: processing, ready (with playlist of the winning attempt), failed (with reason), unknown', async (t) => {
  const { base, videos } = await start(t);
  const id = (await (await post(base, Buffer.alloc(10))).json()).id;
  assert.deepEqual(await (await fetch(`${base}/api/videos/${id}`)).json(), { id, title: 'Untitled', status: 'processing' });

  Object.assign(videos.get(id)!, { status: 'ready', readyAttempt: 2, durationSeconds: 12, renditions: [{ width: 426, height: 240, videoKbps: 400 }] });
  const ready = await (await fetch(`${base}/api/videos/${id}`)).json();
  assert.equal(ready.playlist, `/stream/${id}/2/master.m3u8`);
  assert.equal(ready.poster, `/stream/${id}/2/poster.jpg`);

  Object.assign(videos.get(id)!, { status: 'failed', reason: 'The file has no video track' });
  const failed = await (await fetch(`${base}/api/videos/${id}`)).json();
  assert.equal(failed.reason, 'The file has no video track');
  assert.equal('playlist' in failed, false);

  assert.equal((await fetch(`${base}/api/videos/AAAAAAAAAAAA`)).status, 404);
  assert.equal((await fetch(`${base}/api/videos/not-an-id`)).status, 404);
});

test('the watch page and its scripts are served locally, with a CSP that allows nothing external', async (t) => {
  const { base } = await start(t);
  const page = await fetch(`${base}/watch/AAAAAAAAAAAA`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy')!, /script-src 'self'/);
  assert.doesNotMatch(await page.text(), /https?:\/\//);
  for (const path of ['/assets/hls.min.js', '/assets/watch.js', '/assets/watch.css']) assert.equal((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(`${base}/assets/../package.json`)).status, 404);
});

test('the page script is valid as a module (it uses top-level await) and the page loads it as one', async () => {
  const { spawnSync } = await import('node:child_process');
  const check = spawnSync(process.execPath, ['--check', new URL('../public/watch.js', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')]);
  assert.equal(check.status, 0, String(check.stderr));
  assert.match(await (await import('node:fs/promises')).readFile(new URL('../public/watch.html', import.meta.url), 'utf8'), /<script type="module" src="\/assets\/watch\.js">/);
});

test('a request target that is not a valid URL gets 400, not a 503 with a stack trace in the log', async (t) => {
  const { base } = await start(t);
  const { connect } = await import('node:net');
  const port = new URL(base).port;
  const answer = await new Promise<string>((resolve) => {
    const socket = connect(Number(port), '127.0.0.1', () => socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let text = '';
    socket.on('data', (chunk) => (text += chunk));
    socket.on('close', () => resolve(text));
  });
  assert.match(answer, /^HTTP\/1\.1 400 /);
});

test('the answer of the database gets lost: a stored video is accepted, a missing one is removed', async (t) => {
  const { db, base, videos, objects } = await start(t);
  const quiet = console.error;
  console.error = () => {};
  t.after(() => void (console.error = quiet));
  const { create, find } = db;
  db.create = async (...args) => {
    await create(...args);
    throw new Error('connection lost');
  };
  assert.equal((await post(base, 'film')).status, 202);
  assert.deepEqual([videos.size, objects.size], [1, 1]);
  db.create = async () => { throw new Error('connection lost'); };
  assert.equal((await post(base, 'film')).status, 503);
  assert.equal(objects.size, 1, 'the second upload is gone');
  db.find = async () => { throw new Error('connection lost'); };
  assert.equal((await post(base, 'film')).status, 503);
  assert.equal(objects.size, 2, 'nobody knows: kept');
  db.find = find;
});
