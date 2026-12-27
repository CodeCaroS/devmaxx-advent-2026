// The HLS ladder: which renditions a source gets and the ffmpeg arguments that make them.
// Everything here is pure, so tests can check it without running ffmpeg.

export type Rung = { width: number; height: number; videoKbps: number; audioKbps: number };
export type Plan = { rungs: Rung[]; hasAudio: boolean };

export const SEGMENT_SECONDS = 4;
// Short side of each rung ("720p" means 720 px on the short side, so portrait video works the same).
const STEPS = [
  { short: 240, videoKbps: 400, audioKbps: 64 },
  { short: 480, videoKbps: 1000, audioKbps: 96 },
  { short: 720, videoKbps: 2500, audioKbps: 128 },
];

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Rungs from low to high (players start at the first one). Never larger than the source. */
export function planLadder(width: number, height: number, hasAudio: boolean): Plan {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const portrait = height > width;
  const dims = (s: number) => {
    const l = even((long * s) / short);
    return portrait ? { width: even(s), height: l } : { width: l, height: even(s) };
  };
  const chosen = STEPS.filter((s) => s.short <= short);
  // Below the smallest step the source itself is the only rung (rounded down to even numbers).
  if (chosen.length === 0) return { rungs: [{ width: width - (width % 2), height: height - (height % 2), videoKbps: STEPS[0].videoKbps, audioKbps: STEPS[0].audioKbps }], hasAudio };
  return { rungs: chosen.map((s) => ({ ...dims(s.short), videoKbps: s.videoKbps, audioKbps: s.audioKbps })), hasAudio };
}

/**
 * One ffmpeg run for all rungs, so they share one decode and one clock: the keyframes are forced at the
 * same timestamps in every rung and every segment starts on one. Output goes to <cwd>/v0, v1, ... and master.m3u8.
 * fMP4 segments (CMAF): smaller than MPEG-TS, one init file per rung, and hls.js and Safari both read them.
 */
export function transcodeArgs(plan: Plan, input: { path: string; demuxer: string; maxSeconds: number; video: number }, threads: number): string[] {
  const n = plan.rungs.length;
  const graph =
    `[0:${input.video}]split=${n}${plan.rungs.map((_, i) => `[s${i}]`).join('')};` +
    plan.rungs.map((r, i) => `[s${i}]scale=${r.width}:${r.height}:flags=bicubic,setsar=1[v${i}]`).join(';');
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    // Untrusted input: only local files, one forced demuxer, and never more than the probed length.
    '-protocol_whitelist', 'file', '-f', input.demuxer, '-t', String(input.maxSeconds), '-i', input.path,
    '-filter_complex', graph,
    '-threads', String(threads),
  ];
  plan.rungs.forEach((r, i) => {
    args.push('-map', `[v${i}]`);
    if (plan.hasAudio) args.push('-map', '0:a:0');
    args.push(`-maxrate:v:${i}`, `${r.videoKbps}k`, `-bufsize:v:${i}`, `${r.videoKbps * 2}k`);
    if (plan.hasAudio) args.push(`-b:a:${i}`, `${r.audioKbps}k`);
  });
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-crf', '23',
    '-sc_threshold', '0', '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
  );
  if (plan.hasAudio) args.push('-c:a', 'aac', '-ac', '2', '-ar', '48000');
  args.push(
    '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', 'v%v/seg_%05d.m4s', '-master_pl_name', 'master.m3u8',
    '-var_stream_map', plan.rungs.map((_, i) => (plan.hasAudio ? `v:${i},a:${i}` : `v:${i}`)).join(' '),
    'v%v/index.m3u8',
  );
  return args;
}

export function posterArgs(input: { path: string; demuxer: string; video: number }, atSeconds: number, out: string): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
    '-ss', atSeconds.toFixed(2), '-f', input.demuxer, '-i', input.path,
    '-map', `0:${input.video}`, '-frames:v', '1', '-vf', "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-q:v', '4', '-y', out,
  ];
}
