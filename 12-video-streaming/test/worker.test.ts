import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Db, Job } from '../src/db.ts';
import type { Tool } from '../src/run.ts';
import type { Storage } from '../src/storage.ts';
import { prefixOf, processJob, runOnce, type Deps } from '../src/worker.ts';

const MP4 = Buffer.from('\0\0\0\x20ftypisom\0\0\0\0');
const probeJson = (width: number, height: number, audio = true) =>
  JSON.stringify({ streams: [{ codec_type: 'video', width, height }, ...(audio ? [{ codec_type: 'audio' }] : [])], format: { duration: '10' } });

async function setup(t: { after(fn: () => Promise<void>): void }, options: { upload?: Buffer; probe?: string; ffmpegCode?: number; failPut?: RegExp } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'worker-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const events: string[] = [];
  const db = {
    finish: async (_job: Job, ready: unknown) => (events.push(`db:ready ${(ready as { renditions: unknown[] }).renditions.length}`), true),
    fail: async (_job: Job, reason: string) => (events.push(`db:fail ${reason}`), true),
    retryLater: async (_job: Job, delay: number) => (events.push(`db:retry ${delay}`), true),
  } as unknown as Db;
  const stored = new Set<string>();
  const storage = {
    getFile: async (_b: string, _k: string, path: string) => writeFile(path, options.upload ?? MP4),
    putFile: async (_b: string, key: string, _p: string, type: string) => {
      if (options.failPut?.test(key)) throw new Error('storage down');
      stored.add(key);
      events.push(`put ${key.split('/').slice(2).join('/')} ${type}`);
    },
    removePrefix: async (_b: string, prefix: string) => {
      for (const key of stored) if (key.startsWith(prefix)) stored.delete(key);
      events.push(`remove ${prefix}`);
    },
  } as unknown as Storage;
  const calls: { command: string; args: string[] }[] = [];
  const tool: Tool = async (command, args, { cwd }) => {
    calls.push({ command, args });
    if (command === 'ffprobe') return { code: 0, stdout: options.probe ?? probeJson(1280, 720), stderr: '' };
    if (args.includes('-filter_complex')) {
      if (options.ffmpegCode) return { code: options.ffmpegCode, stdout: '', stderr: 'boom\nMoov atom not found' };
      const rungs = args.filter((a) => a.startsWith('-maxrate:v:')).length;
      await writeFile(join(cwd!, 'master.m3u8'), '#EXTM3U');
      for (let i = 0; i < rungs; i++) {
        await writeFile(join(cwd!, `v${i}`, 'index.m3u8'), '#EXTM3U');
        await writeFile(join(cwd!, `v${i}`, 'init.mp4'), 'x');
        await writeFile(join(cwd!, `v${i}`, 'seg_00000.m4s'), 'x');
      }
    } else await writeFile(args.at(-1)!, 'jpg');
    return { code: 0, stdout: '', stderr: '' };
  };
  const deps: Deps = { db, storage, tool, limits: { maxSeconds: 600, maxSide: 4096 }, scratch, threads: 1, transcodeTimeoutMs: 1000 };
  return { deps, events, calls, stored };
}
const job: Job = { videoId: 'AAAAAAAAAAAA', attempt: 1, maxAttempts: 3 };
const live = () => new AbortController().signal;

test('the master playlist is written last, after every segment and media playlist', async (t) => {
  const { deps, events } = await setup(t);
  await processJob(deps, job, live());
  const puts = events.filter((e) => e.startsWith('put '));
  assert.equal(puts.at(-1), 'put master.m3u8 application/vnd.apple.mpegurl');
  assert.equal(puts.length, 3 * 3 + 1 + 1, 'per rung: init, segment, playlist; plus poster and master');
  const order = (re: RegExp) => events.findIndex((e) => re.test(e));
  assert.ok(order(/seg_/) < order(/index\.m3u8/) && order(/index\.m3u8/) < order(/master/));
  assert.ok(events.indexOf('db:ready 3') > order(/master/));
});

test('a retry writes under its own attempt prefix and removes the old ones once it is ready', async (t) => {
  const { deps, events, stored } = await setup(t);
  await processJob(deps, { ...job, attempt: 2 }, live());
  assert.ok([...stored].every((k) => k.startsWith(prefixOf({ videoId: job.videoId, attempt: 2 }))));
  assert.ok(events.includes(`remove ${prefixOf({ videoId: job.videoId, attempt: 1 })}`));
});

test('a file that is not a video is failed at once with a reason, nothing is uploaded', async (t) => {
  const { deps, events, calls } = await setup(t, { upload: Buffer.from('#EXTM3U\n#EXTINF:1,\n/etc/passwd\n') });
  await processJob(deps, job, live());
  assert.ok(events.some((e) => /^db:fail This is not an MP4/.test(e)));
  assert.equal(calls.length, 0, 'ffprobe and ffmpeg never ran on it');
  assert.ok(!events.some((e) => e.startsWith('put ')));
});

test('ffmpeg failing on a probed file fails the video without retries', async (t) => {
  const { deps, events } = await setup(t, { ffmpegCode: 1 });
  await processJob(deps, job, live());
  assert.deepEqual(events.filter((e) => e.startsWith('db:')), ['db:fail Transcoding failed: Moov atom not found']);
});

test('a storage error is retried later with a growing delay, and fails after the last attempt', async (t) => {
  const { deps, events } = await setup(t, { failPut: /seg_/ });
  const quiet = console.error;
  console.error = () => {};
  t.after(async () => void (console.error = quiet));
  await processJob(deps, job, live());
  await processJob(deps, { ...job, attempt: 2 }, live());
  await processJob(deps, { ...job, attempt: 3 }, live());
  assert.deepEqual(events.filter((e) => e.startsWith('db:')), ['db:retry 5000', 'db:retry 10000', 'db:fail Processing failed after 3 attempts']);
  assert.ok(events.includes(`remove ${prefixOf(job)}`), 'half-written files are removed');
});

test('a lost lease publishes nothing', async (t) => {
  const { deps, events } = await setup(t);
  const lost = new AbortController();
  const tool = deps.tool;
  deps.tool = async (c, a, o) => (a.includes('-filter_complex') ? (lost.abort(), tool(c, a, o)) : tool(c, a, o));
  await processJob(deps, job, lost.signal);
  assert.ok(!events.some((e) => e.startsWith('db:') || e.includes('master')));
});

test('the portrait source gets a portrait ladder and the no-audio source no audio streams', async (t) => {
  const { deps, calls } = await setup(t, { probe: probeJson(720, 1280, false) });
  await processJob(deps, job, live());
  const args = calls.find((c) => c.command === 'ffmpeg')!.args;
  assert.match(args[args.indexOf('-filter_complex') + 1], /scale=240:426.*scale=480:854.*scale=720:1280/);
  assert.equal(args.includes('-c:a'), false);
});

test('runOnce: nothing to claim means no work', async (t) => {
  const { deps } = await setup(t);
  deps.db = { claim: async () => null } as unknown as Db;
  assert.equal(await runOnce(deps, 'w', 1000), false);
});

test('scratch directory is removed after a job', async (t) => {
  const { deps } = await setup(t);
  await mkdir(deps.scratch, { recursive: true });
  await processJob(deps, job, live());
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(deps.scratch), []);
});

test('after a hard kill the next start removes old job directories but not recent ones or the health file', async (t) => {
  const { deps } = await setup(t);
  const { sweepScratch } = await import('../src/worker.ts');
  const { readdir, utimes } = await import('node:fs/promises');
  await writeFile(join(deps.scratch, 'alive'), '');
  await mkdir(join(deps.scratch, 'OLDOLDOLDOLD-abc123', 'out'), { recursive: true });
  await mkdir(join(deps.scratch, 'NEWNEWNEWNEW-def456'));
  const old = new Date(Date.now() - 3 * 3600_000);
  await utimes(join(deps.scratch, 'OLDOLDOLDOLD-abc123'), old, old);
  await sweepScratch(deps.scratch, 3600_000);
  assert.deepEqual((await readdir(deps.scratch)).sort(), ['NEWNEWNEWNEW-def456', 'alive']);
});

test('one failed upload stops the others; the clean-up runs only after every started upload has ended', async (t) => {
  const { deps, stored } = await setup(t);
  const putFile = deps.storage.putFile;
  let calls = 0;
  deps.storage.putFile = async (...args) => {
    if (++calls === 1) throw new Error('storage hiccup');
    await new Promise((resolve) => setTimeout(resolve, 40)); // slower than the failure, as a real upload is
    await putFile(...args);
  };
  const quiet = console.error;
  console.error = () => {};
  t.after(() => void (console.error = quiet));
  await processJob(deps, job, live());
  await new Promise((resolve) => setTimeout(resolve, 200)); // a leftover upload would land in here
  assert.equal(calls, 4, 'no new upload is started after the first failure (4 lanes)');
  assert.deepEqual([...stored], [], 'nothing is left behind under the attempt prefix');
});

test('the database stored the result but its answer got lost: the files of the finished video stay', async (t) => {
  const { deps, events, stored } = await setup(t);
  deps.db.finish = async () => { throw new Error('connection lost'); };
  deps.db.find = async () => ({ status: 'ready', readyAttempt: 1 }) as never;
  await processJob(deps, job, live());
  assert.ok(stored.has(`${prefixOf(job)}master.m3u8`));
  assert.deepEqual(events.filter((e) => /^db:|^remove/.test(e)), [], 'no retry, nothing removed');
});

test('the database does not answer at all: tried again later, the files stay until then', async (t) => {
  const { deps, events, stored } = await setup(t);
  const quiet = console.error;
  console.error = () => {};
  t.after(async () => void (console.error = quiet));
  const { finish } = deps.db;
  deps.db.finish = deps.db.find = async () => { throw new Error('connection lost'); };
  await processJob(deps, job, live());
  assert.ok(stored.has(`${prefixOf(job)}master.m3u8`));
  assert.ok(events.includes('db:retry 5000'));
  deps.db.finish = finish;
  await processJob(deps, { ...job, attempt: 2 }, live());
  assert.ok(!stored.has(`${prefixOf(job)}master.m3u8`), 'cleaned up by the attempt that succeeded');
});
