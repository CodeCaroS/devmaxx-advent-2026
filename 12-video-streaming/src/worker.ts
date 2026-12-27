import { mkdir, mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db, Job } from './db.ts';
import { planLadder, posterArgs, transcodeArgs } from './ladder.ts';
import { probeFile, Rejected, sniffDemuxer, type Limits } from './probe.ts';
import type { Tool } from './run.ts';
import { STREAMS, UPLOADS, type Storage } from './storage.ts';

export type Deps = {
  db: Db;
  storage: Storage;
  tool: Tool;
  limits: Limits;
  scratch: string;
  threads: number;
  transcodeTimeoutMs: number;
};

const TYPES: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl',
  m4s: 'video/iso.segment',
  mp4: 'video/mp4',
  jpg: 'image/jpeg',
};
const typeOf = (name: string) => TYPES[name.split('.').pop()!] ?? 'application/octet-stream';

/** Where one attempt writes. A retry never touches the files of the attempt before it. */
export const prefixOf = (job: Pick<Job, 'videoId' | 'attempt'>) => `${job.videoId}/${job.attempt}/`;

async function inParallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  // After the first failure no new item starts, and the call returns only when every started one has ended:
  // the clean-up that follows must not race with an upload that is still running.
  const lanes = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      try {
        await fn(item);
      } catch (error) {
        queue.length = 0;
        throw error;
      }
    }
  });
  const failed = (await Promise.allSettled(lanes)).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Original -> ladder -> storage. The master playlist is the last object written and the database says
 * "ready" after that, so a player can only ever find a video whose segments are all there.
 * `signal` fires when the lease is lost: ffmpeg is killed and nothing is published.
 */
export async function processJob(deps: Deps, job: Job, signal: AbortSignal, delay = (attempt: number) => 5000 * 2 ** (attempt - 1)) {
  const { db, storage, tool } = deps;
  const work = await mkdtemp(join(deps.scratch, `${job.videoId}-`));
  let published = false;
  let unsure = false;
  try {
    const input = join(work, 'input');
    await storage.getFile(UPLOADS, job.videoId, input, signal);
    const file = await open(input);
    const head = Buffer.alloc(16);
    await file.read(head, 0, 16, 0).finally(() => file.close());
    const demuxer = sniffDemuxer(head);
    if (!demuxer) throw new Rejected('This is not an MP4, MOV, MKV, WebM or AVI video file');
    const probe = await probeFile(input, demuxer, deps.limits, tool);
    const plan = planLadder(probe.width, probe.height, probe.hasAudio);

    const out = join(work, 'out');
    await mkdir(out);
    for (let i = 0; i < plan.rungs.length; i++) await mkdir(join(out, `v${i}`));
    const maxSeconds = Math.ceil(probe.durationSeconds) + 2;
    const run = await tool('ffmpeg', transcodeArgs(plan, { path: input, demuxer, maxSeconds, video: probe.videoIndex }, deps.threads), { cwd: out, timeoutMs: deps.transcodeTimeoutMs, signal });
    if (run.code === null) throw new Rejected('Transcoding took longer than the time limit');
    if (run.code !== 0) throw new Rejected(`Transcoding failed: ${run.stderr.trim().split('\n').pop()}`);
    const poster = await tool('ffmpeg', posterArgs({ path: input, demuxer, video: probe.videoIndex }, Math.min(1, probe.durationSeconds / 2), join(out, 'poster.jpg')), { timeoutMs: 30_000, signal });
    if (poster.code !== 0) throw new Error(`Poster failed: ${poster.stderr.trim()}`);

    const files = (await readdir(out, { recursive: true })).map((f) => f.replaceAll('\\', '/')).filter((f) => /\.\w+$/.test(f));
    const segments = files.filter((f) => /\.(m4s|mp4)$/.test(f));
    const playlists = files.filter((f) => f.endsWith('/index.m3u8'));
    if (playlists.length !== plan.rungs.length || !segments.length || !files.includes('master.m3u8')) throw new Error('Transcoding left an incomplete result');
    const put = (name: string) => storage.putFile(STREAMS, prefixOf(job) + name, join(out, name), typeOf(name));
    await inParallel(segments, 4, put);
    await inParallel([...playlists, 'poster.jpg'], 4, put);
    if (signal.aborted) return;
    await put('master.m3u8'); // the video exists for players from here on

    const result = { durationSeconds: probe.durationSeconds, renditions: plan.rungs.map(({ width, height, videoKbps }) => ({ width, height, videoKbps })) };
    published = await db.finish(job, result).catch(async (error) => {
      // No answer does not mean "not stored". From here on these files may belong to a video people are watching.
      unsure = true;
      const video = await db.find(job.videoId);
      if (video?.status === 'ready' && video.readyAttempt === job.attempt) return true;
      throw error;
    });
    if (published) for (let a = 1; a < job.attempt; a++) await storage.removePrefix(STREAMS, prefixOf({ ...job, attempt: a })).catch(() => {});
  } catch (error) {
    if (signal.aborted) return; // the lease is gone; the worker that took over decides what happens
    if (error instanceof Rejected) await db.fail(job, error.message);
    else if (job.attempt >= job.maxAttempts) await db.fail(job, `Processing failed after ${job.attempt} attempts`);
    else await db.retryLater(job, delay(job.attempt), (error as Error).message);
    if (!(error instanceof Rejected)) console.error(`Job ${job.videoId} attempt ${job.attempt}:`, (error as Error).message);
  } finally {
    // Unsure: a later attempt cleans up as soon as it has finished.
    if (!published && !unsure) await storage.removePrefix(STREAMS, prefixOf(job)).catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
}

/** Claims one job, keeps its lease alive while it runs. Returns false if there was nothing to do. */
export async function runOnce(deps: Deps, worker: string, leaseMs: number): Promise<boolean> {
  const job = await deps.db.claim(worker, leaseMs);
  if (!job) return false;
  const lost = new AbortController();
  const beat = setInterval(() => {
    deps.db.extend(job, leaseMs).then((ok) => ok || lost.abort(), () => {}); // a failed beat is retried at the next tick
  }, leaseMs / 3);
  try {
    await processJob(deps, job, lost.signal);
  } finally {
    clearInterval(beat);
  }
  return true;
}

/**
 * A worker that was killed hard (OOM, SIGKILL after the grace period) leaves its job directory on the scratch
 * volume, and the volume outlives the container. Called at start. Replicas may share the volume, so only
 * directories older than any job can run are removed.
 */
export async function sweepScratch(scratch: string, olderThanMs: number) {
  for (const entry of await readdir(scratch, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(scratch, entry.name);
    if (Date.now() - (await stat(path)).mtimeMs > olderThanMs) await rm(path, { recursive: true, force: true });
  }
}
