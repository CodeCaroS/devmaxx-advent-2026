import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planLadder, transcodeArgs } from '../src/ladder.ts';

const heights = (w: number, h: number) => planLadder(w, h, true).rungs.map((r) => `${r.width}x${r.height}`);

test('a 1080p source gets 240p, 480p and 720p, and no rung is larger than the source', () => {
  assert.deepEqual(heights(1920, 1080), ['426x240', '854x480', '1280x720']);
});

test('no upscaling: a 640x360 source gets only 240p, a source below 240p keeps its own size', () => {
  assert.deepEqual(heights(640, 360), ['426x240']);
  assert.deepEqual(heights(854, 480), ['428x240', '854x480']); // 427 rounds to an even 428
  assert.deepEqual(heights(160, 120), ['160x120']);
});

test('portrait video is laddered by its short side', () => {
  assert.deepEqual(heights(1080, 1920), ['240x426', '480x854', '720x1280']);
  assert.deepEqual(heights(720, 1280), ['240x426', '480x854', '720x1280']);
});

test('odd source sizes give even rung sizes (H.264 4:2:0 needs them)', () => {
  assert.deepEqual(heights(161, 121), ['160x120']);
  for (const r of planLadder(1001, 563, true).rungs) assert.ok(r.width % 2 === 0 && r.height % 2 === 0);
});

test('ffmpeg arguments: whitelist, forced demuxer, time cap, aligned keyframes, one run for all rungs', () => {
  const args = transcodeArgs(planLadder(1280, 720, true), { path: '/w/input', demuxer: 'mov', maxSeconds: 12, video: 0 }, 2);
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(at('-protocol_whitelist'), 'file');
  assert.ok(args.indexOf('-f') < args.indexOf('-i') && args[args.indexOf('-f') + 1] === 'mov');
  assert.equal(at('-t'), '12');
  assert.match(at('-force_key_frames'), /n_forced\*4/);
  assert.equal(at('-sc_threshold'), '0');
  assert.equal(at('-var_stream_map'), 'v:0,a:0 v:1,a:1 v:2,a:2');
  assert.equal(at('-hls_segment_type'), 'fmp4');
  assert.ok(args.every((a) => typeof a === 'string'));
});

test('a source without audio gets no audio mapping', () => {
  const args = transcodeArgs(planLadder(640, 360, false), { path: 'x', demuxer: 'mov', maxSeconds: 5, video: 2 }, 1);
  assert.match(args[args.indexOf('-filter_complex') + 1], /^\[0:2\]split/, 'the stream that was probed');
  assert.equal(args.includes('-c:a'), false);
  assert.equal(args[args.indexOf('-var_stream_map') + 1], 'v:0');
});
