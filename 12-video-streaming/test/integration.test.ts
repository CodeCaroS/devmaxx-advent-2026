import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { connectDb } from '../src/db.ts';
import { runTool } from '../src/run.ts';
import { connectStorage, STREAMS, UPLOADS } from '../src/storage.ts';
import { streamUpload } from '../src/upload.ts';
import { runOnce, type Deps } from '../src/worker.ts';

// Needs Postgres, object storage and ffmpeg: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, S3_ENDPOINT } = process.env;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Own schema, so these tests do not take jobs that belong to a running stack.
async function ownSchema(t: { after(fn: () => Promise<void>): void }) {
  const schema = `t_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.href;
}

test('job queue on real Postgres', { skip: !DATABASE_URL }, async (t) => {
  const db = await connectDb(await ownSchema(t));
  t.after(() => db.close());
  const ids = Array.from({ length: 6 }, (_, i) => `JOB${i}AAAAAAAA`.slice(0, 12));
  for (const id of ids) await db.create(id, 'x', 1);

  await t.test('workers claiming at once never get the same job (SKIP LOCKED)', async () => {
    const claims = await Promise.all(Array.from({ length: 6 }, (_, i) => db.claim(`w${i}`, 60_000)));
    assert.equal(new Set(claims.map((c) => c!.videoId)).size, 6);
    assert.equal(await db.claim('late', 60_000), null);
    assert.ok(claims.every((c) => c!.attempt === 1));
  });

  await t.test('a job whose lease ran out is taken over; the old holder can no longer change anything', async () => {
    const id = 'LEASEAAAAAAA';
    await db.create(id, 'x', 1);
    const first = (await db.claim('a', 100))!;
    assert.equal(first.videoId, id);
    await sleep(250);
    const second = (await db.claim('b', 60_000))!;
    assert.deepEqual([second.videoId, second.attempt], [id, 2]);
    assert.equal(await db.extend(first, 1000), false);
    assert.equal(await db.finish(first, { durationSeconds: 1, renditions: [] }), false);
    assert.equal((await db.find(id))!.status, 'processing');
    assert.equal(await db.finish(second, { durationSeconds: 1, renditions: [] }), true);
    const video = (await db.find(id))!;
    assert.deepEqual([video.status, video.readyAttempt], ['ready', 2]);
  });

  await t.test('a worker that keeps dying: after max attempts the video is failed, not retried forever', async () => {
    const id = 'DEADAAAAAAAA';
    await db.create(id, 'x', 1);
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal((await db.claim('w', 50))!.attempt, attempt);
      await sleep(150);
    }
    assert.equal(await db.claim('w', 50), null);
    const video = (await db.find(id))!;
    assert.equal(video.status, 'failed');
    assert.match(video.reason!, /kept failing/);
  });

  await t.test('retryLater hides the job until its time', async () => {
    const id = 'RETRYAAAAAAA';
    await db.create(id, 'x', 1);
    const job = (await db.claim('w', 60_000))!;
    assert.equal(await db.retryLater(job, 60_000, 'storage down'), true);
    assert.equal(await db.claim('w', 60_000), null);
  });
});

test('replicas starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const url = await ownSchema(t);
  const replicas = await Promise.all(Array.from({ length: 8 }, () => connectDb(url)));
  await Promise.all(replicas.map((db) => db.close()));
});

test('upload to real storage, transcode with real ffmpeg, check the result with ffprobe', { skip: !DATABASE_URL || !S3_ENDPOINT || !hasFfmpeg, timeout: 240_000 }, async (t) => {
  const db = await connectDb(await ownSchema(t));
  const storage = await connectStorage(S3_ENDPOINT!);
  const dir = await mkdtemp(join(tmpdir(), 'it-'));
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const deps: Deps = { db, storage, tool: runTool, limits: { maxSeconds: 600, maxSide: 4096 }, scratch: dir, threads: 2, transcodeTimeoutMs: 120_000 };
  const make = async (name: string, ...args: string[]) => {
    const path = join(dir, name);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, path]);
    assert.equal(r.status, 0, String(r.stderr));
    return path;
  };
  const submit = async (id: string, path: string) => {
    await streamUpload(createReadStream(path), storage.sink(UPLOADS, id, 'application/octet-stream'), { maxBytes: 50e6, partBytes: 5 * 1024 * 1024 });
    await db.create(id, id, 1);
    assert.equal(await runOnce(deps, 'test', 60_000), true);
    return (await db.find(id))!;
  };
  const probe = (path: string) => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path]).stdout.toString());

  await t.test('landscape with audio: 3 rungs, H.264 + AAC, segments of at most 4.x s, same boundaries in every rung', async () => {
    const src = await make('land.mp4', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-pix_fmt', 'yuv420p', '-shortest');
    const video = await submit('LANDSCAPEAAA', src);
    assert.equal(video.status, 'ready');
    assert.deepEqual(video.renditions!.map((r) => r.height), [240, 480, 720]);
    const base = join(dir, 'out');
    const durations: string[] = [];
    for (let i = 0; i < 3; i++) {
      const playlist = join(dir, `i${i}.m3u8`);
      await storage.getFile(STREAMS, `LANDSCAPEAAA/1/v${i}/index.m3u8`, playlist);
      const text = await readFile(playlist, 'utf8');
      const extinf = [...text.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
      assert.ok(extinf.length >= 2 && extinf.every((d) => d <= 4.5), `segments ${extinf}`);
      durations.push(extinf.map((d) => d.toFixed(1)).join(','));
      assert.match(text, /#EXT-X-ENDLIST/);
    }
    assert.equal(new Set(durations).size, 1, `rungs differ: ${durations}`);
    const master = join(dir, 'master.m3u8');
    await storage.getFile(STREAMS, 'LANDSCAPEAAA/1/master.m3u8', master);
    assert.equal((await readFile(master, 'utf8')).match(/#EXT-X-STREAM-INF/g)!.length, 3);
    void base;
  });

  await t.test('portrait and tiny sources are not scaled up, no audio is fine', async () => {
    const portrait = await submit('PORTRAITAAAAA', await make('p.mp4', '-f', 'lavfi', '-i', 'testsrc=size=540x960:rate=25:duration=5', '-pix_fmt', 'yuv420p'));
    assert.deepEqual(portrait.renditions!.map((r) => `${r.width}x${r.height}`), ['240x426', '480x854']);
    const tiny = await submit('TINYAAAAAAAA', await make('t.mkv', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=25:duration=3', '-pix_fmt', 'yuv420p'));
    assert.deepEqual(tiny.renditions!.map((r) => `${r.width}x${r.height}`), ['160x120']);
    await storage.getFile(STREAMS, 'PORTRAITAAAAA/1/v1/init_1.mp4', join(dir, 'init.mp4'));
    assert.equal(probe(join(dir, 'init.mp4')).streams.filter((s: { codec_type: string }) => s.codec_type === 'audio').length, 0);
  });

  await t.test('broken and disguised files fail with a reason and leave nothing in the stream bucket', async () => {
    const junk = join(dir, 'junk.mp4');
    await writeFile(junk, Buffer.concat([Buffer.from('\0\0\0\x20ftypisom'), Buffer.alloc(5000, 7)]));
    const broken = await submit('BROKENAAAAAA', junk);
    assert.equal(broken.status, 'failed');
    assert.match(broken.reason!, /not a readable video|Transcoding failed/);
    const text = join(dir, 'fake.mp4'); // a playlist named .mp4
    await writeFile(text, '#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n');
    const disguised = await submit('DISGUISEDAAA', text);
    assert.equal(disguised.status, 'failed');
    assert.match(disguised.reason!, /not an MP4/);
    await assert.rejects(storage.getFile(STREAMS, 'BROKENAAAAAA/1/master.m3u8', join(dir, 'nothing')));
  });
});
