import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProbe, probeFile, Rejected, sniffDemuxer } from '../src/probe.ts';

const limits = { maxSeconds: 600, maxSide: 4096 };
const ok = { streams: [{ codec_type: 'video', width: 1280, height: 720 }, { codec_type: 'audio' }], format: { duration: '12.5' } };

test('the container is recognised by its first bytes, not by a name', () => {
  assert.equal(sniffDemuxer(Buffer.from('\0\0\0\x20ftypisom\0\0\0\0')), 'mov');
  assert.equal(sniffDemuxer(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), 'matroska');
  assert.equal(sniffDemuxer(Buffer.from('RIFF\0\0\0\0AVI LIST')), 'avi');
  // Text-based formats that ffmpeg could follow to other files are never selected.
  assert.equal(sniffDemuxer(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n')), null);
  assert.equal(sniffDemuxer(Buffer.from('ffconcat version 1.0\nfile /etc/passwd\n')), null);
  assert.equal(sniffDemuxer(Buffer.alloc(0)), null);
});

test('a cover picture in front of the film is not taken for the film', () => {
  const cover = { index: 0, codec_type: 'video', width: 600, height: 600, disposition: { attached_pic: 1 } };
  const probe = checkProbe({ ...ok, streams: [cover, { index: 1, codec_type: 'audio' }, { ...ok.streams[0], index: 2 }] }, limits);
  assert.deepEqual([probe.videoIndex, probe.width], [2, 1280]);
});

test('a normal video passes and reports size and audio', () => {
  assert.deepEqual(checkProbe(ok, limits), { videoIndex: 0, durationSeconds: 12.5, width: 1280, height: 720, hasAudio: true });
  assert.equal(checkProbe({ ...ok, streams: [ok.streams[0]] }, limits).hasAudio, false);
});

test('rotation swaps the sides: a phone clip stored as 1920x1080 with 90 degrees is portrait', () => {
  const rotated = { ...ok, streams: [{ codec_type: 'video', width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] }] };
  assert.deepEqual([checkProbe(rotated, limits).width, checkProbe(rotated, limits).height], [1080, 1920]);
});

test('files that are not usable video are rejected with a reason', () => {
  const cases: [object, RegExp][] = [
    [{ streams: [{ codec_type: 'audio' }], format: { duration: '5' } }, /no video/],
    [{ streams: [{ codec_type: 'video', width: 600, height: 600, disposition: { attached_pic: 1 } }], format: { duration: '5' } }, /no video/],
    [{ streams: ok.streams, format: {} }, /duration/],
    [{ streams: ok.streams, format: { duration: '601' } }, /longer than 600/],
    [{ streams: [{ codec_type: 'video', width: 8000, height: 100 }], format: { duration: '5' } }, /larger than 4096/],
  ];
  for (const [json, reason] of cases) assert.throws(() => checkProbe(json, limits), (e) => e instanceof Rejected && reason.test(e.message));
});

test('ffprobe failing means "not a readable video"; arguments carry the whitelist and the forced demuxer', async () => {
  let seen: string[] = [];
  const failing = async (_c: string, args: string[]) => ((seen = args), { code: 1, stdout: '', stderr: 'Invalid data' });
  await assert.rejects(probeFile('/w/input', 'mov', limits, failing), /not a readable video/);
  assert.deepEqual(seen.slice(seen.indexOf('-protocol_whitelist'), seen.indexOf('-protocol_whitelist') + 4), ['-protocol_whitelist', 'file', '-f', 'mov']);
});

test('ffprobe output that is not JSON (cut at the 1 MB cap, or garbage) rejects the file instead of retrying the job', async () => {
  const cut = async () => ({ code: 0, stdout: '"codec_type": "video"}]}', stderr: '' });
  await assert.rejects(probeFile('/w/input', 'mov', limits, cut), (e) => e instanceof Rejected && /unreadable/.test(e.message));
});
