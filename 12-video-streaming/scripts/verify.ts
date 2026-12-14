// End-to-end check against a running stack. Runs where ffmpeg exists (the worker container):
//   docker compose exec worker node scripts/verify.ts [base] [--premiere]
// Makes test videos with ffmpeg, uploads them, waits for the result, then checks it with ffprobe and ffmpeg
// reading the HLS URL through the CDN, and checks the headers of what the CDN serves.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, openAsBlob, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2]?.startsWith('http') ? process.argv[2] : 'http://cdn';
const premiere = process.argv.includes('--premiere');
const dir = mkdtempSync(join(tmpdir(), 'verify-'));
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const ffmpeg = (name: string, ...args: string[]) => {
  const path = join(dir, name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, path]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  return path;
};
const src = (spec: string, audio: boolean) => ['-f', 'lavfi', '-i', spec, ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-shortest'] : []), '-pix_fmt', 'yuv420p'];

const writeJunk = (name: string, content: Buffer) => (writeFileSync(join(dir, name), content), join(dir, name));
const fixtures: Record<string, string> = premiere
  ? { premiere: ffmpeg('premiere.mp4', ...src('testsrc2=size=1280x720:rate=25:duration=24', true)) }
  : {
      landscape: ffmpeg('landscape.mp4', ...src('testsrc=size=1280x720:rate=25:duration=12', true), '-t', '12'),
      'no-audio': ffmpeg('noaudio.mp4', ...src('testsrc=size=640x360:rate=30:duration=8', false)),
      portrait: ffmpeg('portrait.mkv', ...src('testsrc=size=720x1280:rate=25:duration=8', true), '-t', '8'),
      broken: writeJunk('broken.mp4', Buffer.concat([Buffer.from('\0\0\0\x20ftypisom'), Buffer.alloc(8000, 9)])),
      'playlist-as-mp4': writeJunk('fake.mp4', Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n')),
    };

const ids: Record<string, string> = {};
for (const [name, path] of Object.entries(fixtures)) {
  const res = await fetch(`${base}/api/videos?title=${encodeURIComponent(name)}`, { method: 'POST', body: await openAsBlob(path) });
  const body = await res.json();
  check(res.status === 202, `upload ${name}: ${res.status}`);
  ids[name] = body.id;
}
if (premiere) {
  console.log(`premiere id ${ids.premiere}`);
}

const info: Record<string, any> = {};
const deadline = Date.now() + 5 * 60_000;
for (const [name, id] of Object.entries(ids)) {
  do {
    info[name] = await (await fetch(`${base}/api/videos/${id}`)).json();
    if (info[name].status === 'processing') await new Promise((r) => setTimeout(r, 1000));
  } while (info[name].status === 'processing' && Date.now() < deadline);
  console.log(`${name}: ${info[name].status}${info[name].reason ? ` (${info[name].reason})` : ''}`, info[name].renditions?.map((r: any) => `${r.width}x${r.height}`).join(' ') ?? '');
}
if (premiere) process.exit(failures ? 1 : 0); // nobody watched it yet: the CDN cache is cold for the load test

{
  const expect: Record<string, string[]> = { landscape: ['426x240', '854x480', '1280x720'], 'no-audio': ['426x240'], portrait: ['240x426', '480x854', '720x1280'] };
  for (const [name, sizes] of Object.entries(expect)) {
    check(info[name].status === 'ready', `${name} is ready`);
    check(JSON.stringify(info[name].renditions.map((r: any) => `${r.width}x${r.height}`)) === JSON.stringify(sizes), `${name} ladder ${sizes.join(' ')}, no upscaling`);
  }
  check(info.broken.status === 'failed' && !!info.broken.reason, `broken file fails with a reason: ${info.broken.reason}`);
  check(info['playlist-as-mp4'].status === 'failed' && /not an MP4/.test(info['playlist-as-mp4'].reason), 'a playlist renamed to .mp4 is refused by content');
  check(!('playlist' in info.broken), 'a failed video has no playlist');

  const probe = (url: string, ...extra: string[]) =>
    JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,http,tcp', '-print_format', 'json', '-show_streams', ...extra, url]).stdout.toString() || '{"streams":[]}');
  for (const name of ['landscape', 'no-audio', 'portrait']) {
    const master = base + info[name].playlist;
    const streams = probe(master).streams;
    check(streams.some((s: any) => s.codec_name === 'h264'), `${name}: ffprobe through the CDN sees H.264`);
    check(streams.some((s: any) => s.codec_name === 'aac') === (name !== 'no-audio'), `${name}: audio ${name === 'no-audio' ? 'absent' : 'AAC'}`);
    for (let i = 0; i < info[name].renditions.length; i++) {
      // Playing = decoding every frame of the rung through nginx.
      const r = spawnSync('ffmpeg', ['-v', 'error', '-protocol_whitelist', 'file,http,tcp', '-i', master.replace('master.m3u8', `v${i}/index.m3u8`), '-f', 'null', '-']);
      check(r.status === 0 && r.stderr.length === 0, `${name} rung ${i} plays to the end through the CDN`);
    }
  }

  const land = info.landscape;
  const root = base + land.playlist.replace('master.m3u8', '');
  const seg = await fetch(`${root}v0/seg_00000.m4s`);
  await seg.arrayBuffer();
  const get = async (url: string, headers: Record<string, string> = {}) => fetch(url, { headers });
  check(seg.headers.get('content-type') === 'video/iso.segment', `segment type ${seg.headers.get('content-type')}`);
  check(/immutable/.test(seg.headers.get('cache-control') ?? ''), 'segment is cache-control immutable');
  check(seg.headers.get('access-control-allow-origin') === '*', 'CORS on the segment');
  const m = await get(base + land.playlist);
  await m.text();
  check(m.headers.get('content-type') === 'application/vnd.apple.mpegurl', `master type ${m.headers.get('content-type')}`);
  const m2 = await get(base + land.playlist);
  check(m2.headers.get('x-cdn-cache') === 'HIT', `second master request: ${m2.headers.get('x-cdn-cache')}`);
  const ranged = await get(`${root}v0/seg_00000.m4s`, { range: 'bytes=0-99' });
  check(ranged.status === 206 && /^bytes 0-99\//.test(ranged.headers.get('content-range') ?? ''), `byte range: ${ranged.status} ${ranged.headers.get('content-range')}`);
  check((await ranged.arrayBuffer()).byteLength === 100, 'range body is 100 bytes');
  const pre = await fetch(`${root}v0/seg_00000.m4s`, { method: 'OPTIONS' });
  check(pre.status === 204 && /Range/.test(pre.headers.get('access-control-allow-headers') ?? ''), `CORS preflight ${pre.status}`);
  check((await get(`${root}v0/seg_99999.m4s`)).status === 404, 'missing segment is 404');
  check((await get(`${base}/stream/${land.id}/1/../../uploads/${land.id}`)).status === 404, 'no path into the uploads bucket');
  check((await fetch(root + 'poster.jpg')).headers.get('content-type') === 'image/jpeg', 'poster is image/jpeg');
  check((await fetch(`${base}/watch/${land.id}`)).status === 200, 'watch page');
}
console.log(failures ? `${failures} checks failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
