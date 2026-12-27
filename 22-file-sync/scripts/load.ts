// Monday morning: a big file changes a little, many small files change, five devices want everything.
// Usage: npm run load -- [base] [size of the big file in MB] [devices]
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevice } from '../src/device.ts';

const [server = 'http://localhost:8080', mbArg = '200', devicesArg = '5'] = process.argv.slice(2);
const dir = await mkdtemp(join(tmpdir(), 'sync-load-'));
const account = `load-${Date.now().toString(36)}`;
const devices = Array.from({ length: Number(devicesArg) }, (_, i) => ({ root: join(dir, `d${i}`), device: createDevice({ root: join(dir, `d${i}`), server, account, name: `d${i}` }) }));
const [first, ...others] = devices;
const total = () => ({ sent: first.device.traffic.sent, received: others.reduce((s, d) => s + d.device.traffic.received, 0) / others.length });
let before = total();
async function round(title: string, bytes: number) {
  const started = Date.now();
  await first.device.sync();
  const up = Date.now();
  await Promise.all(others.map((d) => d.device.sync()));
  const now = total();
  console.log(`${title.padEnd(34)} changed ${(bytes / 1e6).toFixed(1).padStart(6)} MB | sent ${((now.sent - before.sent) / 1e6).toFixed(2).padStart(6)} MB in ${((up - started) / 1000).toFixed(1)} s | fetched per device ${((now.received - before.received) / 1e6).toFixed(2).padStart(6)} MB in ${((Date.now() - up) / 1000).toFixed(1)} s`);
  before = now;
}
try {
  await mkdir(first.root);
  const big = randomBytes(Number(mbArg) * 1e6);
  await writeFile(join(first.root, 'big.bin'), big);
  await round('big file, first time', big.length);
  const changed = Buffer.concat([big.subarray(0, big.length / 2), randomBytes(1000), big.subarray(big.length / 2)]);
  await writeFile(join(first.root, 'big.bin'), changed);
  await round('1 KB inserted in the middle', 1000);
  await writeFile(join(first.root, 'copy of big.bin'), changed);
  await round('the whole file copied', changed.length);
  for (let i = 0; i < 500; i++) await writeFile(join(first.root, `small-${i}.txt`), `note ${i}\n`.repeat(100));
  await round('500 small files', 500 * 900);
  for (const d of others) if (!(await readFile(join(d.root, 'copy of big.bin'))).equals(changed)) throw new Error('Files differ');
  console.log('OK: the files are equal on all devices');
} finally {
  await rm(dir, { recursive: true, force: true });
}
