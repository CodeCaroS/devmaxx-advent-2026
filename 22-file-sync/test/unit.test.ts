import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chunkFile, MAX, MIN } from '../src/chunker.ts';
import { conflictPath, validPath } from '../src/paths.ts';

async function chunksOf(data: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'chunks-'));
  await writeFile(join(dir, 'f'), data);
  const file = await open(join(dir, 'f'));
  try {
    return await chunkFile(file);
  } finally {
    await file.close();
    await rm(dir, { recursive: true });
  }
}

test('pieces cover the file without gaps, within the size limits', async () => {
  for (const size of [0, 1, MIN, MAX, 9_000_001]) {
    const chunks = await chunksOf(randomBytes(size));
    assert.equal(chunks.reduce((sum, c) => (assert.equal(c.offset, sum), sum + c.size), 0), size);
    assert.ok(chunks.every((c, i) => c.size <= MAX && (c.size >= MIN || i === chunks.length - 1)));
  }
  assert.ok((await chunksOf(Buffer.alloc(3 * MAX))).length >= 3, 'all zeros too');
});

test('one byte inserted at the start changes one or two pieces, not all', async () => {
  const data = randomBytes(20_000_000);
  const before = new Set((await chunksOf(data)).map((c) => c.hash));
  assert.ok(before.size > 30 && before.size < 120, `${before.size} pieces`);
  for (const at of [0, 10_000_000]) {
    const after = await chunksOf(Buffer.concat([data.subarray(0, at), Buffer.from('x'), data.subarray(at)]));
    assert.ok(after.filter((c) => !before.has(c.hash)).length <= 2);
  }
});

test('paths that lead elsewhere or that Windows cannot store are refused', () => {
  for (const good of ['a', 'a/b.txt', 'Übung (1)/ä.pdf', '.env', '...a']) assert.ok(validPath(good), good);
  for (const bad of ['', '/a', 'a/', '../a', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'C:/x', 'a\0', 'a.', 'a ', '.sync-state.json', 'x'.repeat(501), 5, null]) assert.ok(!validPath(bad), String(bad));
});

test('conflict names keep folder and ending', () => {
  const at = new Date('2026-12-21T09:15:00Z');
  assert.match(conflictPath('a.b/report.txt', 'laptop', at), /^a\.b\/report \(Konflikt laptop 2026-12-21 09-15-00 \w+\)\.txt$/);
  assert.match(conflictPath('a.b/.env', 'x', at), /^a\.b\/\.env \(Konflikt/);
  assert.ok(validPath(conflictPath('a.b/report', 'x', at)));
  for (const long of [`${'x'.repeat(250)}.txt`, `a/${'ü😀'.repeat(41)}.txt`, `a.${'y'.repeat(245)}`, `${'d/'.repeat(240)}report.txt`, `${'d/'.repeat(213)}${'z'.repeat(70)}.txt`]) {
    const copy = conflictPath(long, 'a-device-with-a-really-long-na', at);
    assert.ok(validPath(copy) && Buffer.byteLength(copy.slice(copy.lastIndexOf('/') + 1)) <= 255 && copy.includes('(Konflikt'), copy);
    assert.ok(copy.isWellFormed());
  }
});
