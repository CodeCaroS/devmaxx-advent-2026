import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

// Cuts a file where its content says so, not every N bytes. If something is inserted at the start,
// the cuts move along with the content, and all later pieces stay the same.
export const MIN = 64 * 1024;
export const MAX = 1024 * 1024;
const BITS = 18; // about 256 KB beyond the minimum on average

/** One fixed random number per byte value. All devices must use the same ones, or nothing would match. */
const GEAR = Uint32Array.from({ length: 256 }, (_, i) => createHash('sha256').update(`gear ${i}`).digest().readUInt32BE(0));
const MASK = (2 ** BITS - 1) << (32 - BITS);

/** Length of the first piece. Without a cut before the end of data: all of it, at most MAX. */
export function cut(data: Uint8Array): number {
  const end = Math.min(data.length, MAX);
  let hash = 0;
  // Each step shifts older bytes out, so the hash depends on the last 32 bytes only.
  for (let i = Math.min(MIN - 32, end); i < end; i++) {
    hash = ((hash << 1) + GEAR[data[i]]) | 0;
    if (i >= MIN - 1 && (hash & MASK) === 0) return i + 1;
  }
  return end;
}

export const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export interface Chunk {
  hash: string;
  offset: number;
  size: number;
}
/** Reads the file piece by piece; a huge file never sits in memory as a whole. */
export async function chunkFile(file: FileHandle): Promise<Chunk[]> {
  const chunks: Chunk[] = [];
  const buffer = Buffer.alloc(4 * MAX);
  let filled = 0;
  let offset = 0;
  for (let ended = false; ; ) {
    while (!ended && filled < buffer.length) {
      const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, offset + filled);
      if (bytesRead === 0) ended = true;
      filled += bytesRead;
    }
    let start = 0;
    while (ended ? start < filled : filled - start >= MAX) {
      const size = cut(buffer.subarray(start, filled));
      chunks.push({ hash: sha256(buffer.subarray(start, start + size)), offset: offset + start, size });
      start += size;
    }
    buffer.copyWithin(0, start, filled);
    filled -= start;
    offset += start;
    if (ended) return chunks;
  }
}
