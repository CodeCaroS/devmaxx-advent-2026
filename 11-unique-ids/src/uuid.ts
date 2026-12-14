// UUIDv4 and UUIDv7 (RFC 9562), only for the comparison. Dependencies are parameters so tests use fakes.
import { randomBytes } from 'node:crypto';

const hex = (bytes: Uint8Array) => {
  const h = Buffer.from(bytes).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export function uuidV4(random: (n: number) => Uint8Array = randomBytes): string {
  const b = random(16).slice();
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return hex(b);
}

/** Layout of section 5.7: 48 bit unix_ts_ms, version 7, 12 bit rand_a, variant 10, 62 bit rand_b. */
export function encodeV7(ms: number, randA: number, randB: Uint8Array): string {
  const b = new Uint8Array(16);
  b.set(randB.subarray(0, 8), 8);
  new DataView(b.buffer).setBigUint64(0, BigInt(ms) << 16n); // writes 6 timestamp bytes plus 2 that follow
  b[6] = 0x70 | (randA >> 8);
  b[7] = randA & 0xff;
  b[8] = (b[8] & 0x3f) | 0x80;
  return hex(b);
}

/**
 * Method 1 of section 6.2: rand_a is a counter, seeded randomly (top bit 0, so there is room to count) in
 * every new millisecond and incremented inside one. A full counter, or a clock that went back, keeps the
 * last timestamp (moving it forward by one ms when full), so IDs of one process never go down.
 */
export function createUuidV7({ now, random = randomBytes }: { now(): number; random?: (n: number) => Uint8Array }) {
  let lastMs = -1;
  let counter = 0;
  return function next(): string {
    const ms = now();
    if (ms > lastMs) {
      lastMs = ms;
      counter = random(2).reduce((acc, byte) => (acc << 8) | byte, 0) & 0x7ff;
    } else if (++counter > 0xfff) {
      lastMs++;
      counter = random(2).reduce((acc, byte) => (acc << 8) | byte, 0) & 0x7ff;
    }
    return encodeV7(lastMs, counter, random(8));
  };
}
