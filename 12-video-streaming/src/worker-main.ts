import { randomUUID } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { connectDb } from './db.ts';
import { runTool } from './run.ts';
import { connectStorage } from './storage.ts';
import { runOnce, sweepScratch, type Deps } from './worker.ts';

const scratch = process.env.SCRATCH_DIR ?? '/tmp/video-work';
await mkdir(scratch, { recursive: true });
const db = await connectDb(process.env.DATABASE_URL ?? 'postgres://video:video@localhost:5432/video');
const storage = await connectStorage(process.env.S3_ENDPOINT ?? 'http://localhost:8333');
const deps: Deps = {
  db,
  storage,
  tool: runTool,
  limits: { maxSeconds: Number(process.env.MAX_SECONDS ?? 1800), maxSide: 4096 },
  scratch,
  threads: Number(process.env.FFMPEG_THREADS ?? 2),
  transcodeTimeoutMs: Number(process.env.TRANSCODE_TIMEOUT_S ?? 900) * 1000,
};
await sweepScratch(scratch, deps.transcodeTimeoutMs * 2); // 2x: no live job on a shared volume is that old
const leaseMs = Number(process.env.LEASE_S ?? 60) * 1000;
const name = `${process.env.HOSTNAME ?? 'worker'}-${randomUUID().slice(0, 4)}`;
// The container health check looks at the age of this file. A timer, not the loop: a job can run for minutes.
const alive = `${scratch}/alive`;
await writeFile(alive, '');
setInterval(() => utimes(alive, new Date(), new Date()).catch(() => {}), 10_000).unref();

let stopping = false;
const stop = () => void (stopping = true);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

console.log(`Worker ${name} ready`);
// A stop signal lets the running job finish, but only up to the grace period of the container;
// if it is killed earlier the lease runs out and another worker repeats the job.
while (!stopping) {
  const worked = await runOnce(deps, name, leaseMs).catch((error) => (console.error('Worker loop:', error.message), false));
  if (!worked) await new Promise((resolve) => setTimeout(resolve, 1000));
}
await db.close();
