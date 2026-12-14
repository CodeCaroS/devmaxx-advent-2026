// Premiere: many viewers start the same video at the same moment, each reads the master playlist, one media
// playlist, the init segment and every segment. Time to first segment (TTFS) = from the start of a viewer
// to the last byte of its first media segment. Run it on a video nobody has watched yet (cold CDN cache).
// Usage: npm run load -- <videoId> [base] [viewers] [rampMs]
const [id, base = 'http://localhost:8080', viewersArg = '300', rampArg = '1000'] = process.argv.slice(2);
if (!id) throw new Error('Usage: npm run load -- <videoId> [base] [viewers] [rampMs]');
const viewers = Number(viewersArg);

const info = await (await fetch(`${base}/api/videos/${id}`)).json();
if (info.status !== 'ready') throw new Error(`video is ${info.status}`);

// "requests" in nginx stub_status is the third number; reading it costs one request itself.
const originRequests = async () => Number((await (await fetch(`${base}/_origin-status`)).text()).match(/\n\s*\d+\s+\d+\s+(\d+)/)![1]);
const before = await originRequests();

const urls = new Set<string>();
const requestMs: number[] = [];
const ttfs: number[] = [];
let errors = 0;
const get = async (url: string) => {
  urls.add(url);
  const t = performance.now();
  const res = await fetch(url);
  const body = await res.arrayBuffer();
  requestMs.push(performance.now() - t);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return new TextDecoder().decode(url.endsWith(".m3u8") ? body : new ArrayBuffer(0));
};
const lines = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'));

async function viewer(index: number) {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * Number(rampArg)));
  const start = performance.now();
  try {
    const master = new URL(info.playlist, base);
    const rungs = lines(await get(master.href));
    // 20 % start on the lowest rung, 50 % in the middle, 30 % on the top one (what an ABR player settles on).
    const pick = index % 10 < 2 ? 0 : index % 10 < 7 ? Math.floor(rungs.length / 2) : rungs.length - 1;
    const mediaUrl = new URL(rungs[pick], master);
    const media = await get(mediaUrl.href);
    await get(new URL(media.match(/#EXT-X-MAP:URI="([^"]+)"/)![1], mediaUrl).href);
    let first = true;
    for (const segment of lines(media)) {
      await get(new URL(segment, mediaUrl).href);
      if (first) ttfs.push(performance.now() - start);
      first = false;
    }
  } catch (error) {
    errors++;
    if (errors <= 3) console.error((error as Error).message);
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: viewers }, (_, i) => viewer(i)));
const seconds = (performance.now() - started) / 1000;
const after = (await originRequests()) - 1; // minus the status request itself
const pct = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

console.log(`${viewers} viewers, ramp ${rampArg} ms, ${requestMs.length} requests in ${seconds.toFixed(1)} s, viewer errors ${errors}`);
console.log(`time to first segment: p50 ${pct(ttfs, 0.5).toFixed(0)} ms, p99 ${pct(ttfs, 0.99).toFixed(0)} ms`);
console.log(`single request:        p50 ${pct(requestMs, 0.5).toFixed(0)} ms, p99 ${pct(requestMs, 0.99).toFixed(0)} ms`);
console.log(`distinct files fetched ${urls.size}; requests that reached the origin ${after - before} (without load: 0)`);
