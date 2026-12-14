import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectDatabase } from './db.ts';
import { createApp, drain, loadAssets } from './server.ts';
import { createSuggest } from './suggest.ts';
import { type Blocklist, createBlocklist } from './text.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const minHits = Number(process.env.MIN_COUNT ?? 5);
const halfLifeMs = Number(process.env.HALF_LIFE_HOURS ?? 72) * 3600 * 1000;
const rebuildMs = Number(process.env.REBUILD_MS ?? 30_000);
const flushMs = Number(process.env.FLUSH_MS ?? 5000);
const blocklistFile = new URL('../blocklist.txt', import.meta.url);

const db = connectDatabase(process.env.DATABASE_URL ?? 'postgres://suggest:suggest@localhost:5432/suggest', halfLifeMs);

let list: Blocklist = createBlocklist([]);
const blocklist = () => {
  try {
    list = createBlocklist(readFileSync(process.env.BLOCKLIST_FILE ?? blocklistFile, 'utf8').split('\n'));
  } catch (error) {
    console.error('Blocklist not readable, keeping the previous one:', (error as Error).message);
  }
  return list;
};
const service = createSuggest({ db, blocklist, minHits, halfLifeMs });

// The server listens at once. Until the first index exists, /api/suggest answers 503 and /healthz fails.
const server = createApp(service, loadAssets(fileURLToPath(new URL('../public', import.meta.url))), {
  cacheSeconds: Number(process.env.CACHE_SECONDS ?? 10),
  sharedPrefixLength: 3,
}).listen(port, host, () => console.log(`Suggestions on port ${port}`));

// Rebuild with setTimeout, not setInterval: a slow build never overlaps the next one.
let stopping = false;
let rebuildTimer: NodeJS.Timeout;
async function rebuildLoop() {
  let wait = rebuildMs;
  try {
    await service.rebuild();
    console.log('Index built', JSON.stringify(service.stats().lastBuild));
  } catch (error) {
    console.error('Index rebuild failed, serving the previous index:', (error as Error).message);
    if (!service.ready()) wait = 1000; // nothing to serve yet: try again soon
  }
  if (!stopping) rebuildTimer = setTimeout(rebuildLoop, wait);
}
rebuildLoop();

const flush = () => service.flush().catch((error) => console.error('Writing searches failed, kept for the next try:', error.message));
const flushTimer = setInterval(flush, flushMs);
setInterval(() => db.prune(minHits).catch(() => {}), 3600 * 1000).unref();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(rebuildTimer);
  clearInterval(flushTimer);
  await drain(server, 3000);
  for (let attempt = 0; attempt < 3 && service.pending() > 0; attempt++) await flush();
  console.log(`Stopped, ${service.pending()} terms not written`);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
