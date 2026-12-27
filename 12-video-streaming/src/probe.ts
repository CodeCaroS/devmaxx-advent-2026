import { runTool, type Tool } from './run.ts';

/** The reason is shown to the uploader, so it says what is wrong with the file. */
export class Rejected extends Error {}

export type Limits = { maxSeconds: number; maxSide: number };
/** videoIndex: the film among the streams of the file. A cover picture is a video stream too and can come first. */
export type Probe = { videoIndex: number; durationSeconds: number; width: number; height: number; hasAudio: boolean };

// The file name is never trusted. The first bytes pick one demuxer, and ffprobe then has to agree that
// it holds real video. Forcing the demuxer keeps ffmpeg's text-based formats (HLS or concat playlists
// that name other files) out of reach.
export function sniffDemuxer(head: Buffer): 'mov' | 'matroska' | 'avi' | null {
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') return 'mov';
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'AVI ') return 'avi';
  return null;
}

type Stream = { index?: number; codec_type?: string; width?: number; height?: number; disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[]; tags?: { rotate?: string } };

/** Turns ffprobe's JSON into what the worker needs, or says why the file cannot become a stream. */
export function checkProbe(json: { streams?: Stream[]; format?: { duration?: string } }, limits: Limits): Probe {
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video?.width || !video.height) throw new Rejected('The file has no video track');
  // Phones store portrait video as landscape pixels plus a rotation. ffmpeg applies it, so the ladder must too.
  const rotation = Math.abs(Number(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0)) % 180;
  const [width, height] = rotation === 90 ? [video.height, video.width] : [video.width, video.height];
  if (Math.max(width, height) > limits.maxSide) throw new Rejected(`Video is larger than ${limits.maxSide} px`);
  const durationSeconds = Number(json.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Rejected('The file has no usable duration');
  if (durationSeconds > limits.maxSeconds) throw new Rejected(`Video is longer than ${limits.maxSeconds} s`);
  return { videoIndex: video.index ?? streams.indexOf(video), durationSeconds, width, height, hasAudio: streams.some((s) => s.codec_type === 'audio') };
}

export async function probeFile(path: string, demuxer: string, limits: Limits, tool: Tool = runTool): Promise<Probe> {
  const args = ['-v', 'error', '-protocol_whitelist', 'file', '-f', demuxer, '-print_format', 'json', '-show_format', '-show_streams', '-i', path];
  const { code, stdout } = await tool('ffprobe', args, { timeoutMs: 30_000 });
  if (code !== 0) throw new Rejected('The file is not a readable video');
  // The output is capped (see run.ts); a file with absurd metadata can leave something that is not JSON.
  let json;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new Rejected('The file metadata is unreadable');
  }
  return checkProbe(json, limits);
}
