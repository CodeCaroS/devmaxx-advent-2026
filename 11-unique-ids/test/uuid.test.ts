import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUuidV7, encodeV7, uuidV4 } from '../src/uuid.ts';

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('UUIDv7 layout matches the test vector of RFC 9562 appendix A.6', () => {
  const randB = Uint8Array.from([0x18, 0xc4, 0xdc, 0x0c, 0x0c, 0x07, 0x39, 0x8f]); // 0b01 + 0x8C4DC0C0C07398F
  assert.equal(encodeV7(0x017f22e279b0, 0xcc3, randB), '017f22e2-79b0-7cc3-98c4-dc0c0c07398f');
});

test('UUIDv4 has version 4 and variant 10', () => {
  assert.match(uuidV4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('UUIDv7 stays increasing in one ms, when the counter is full and when the clock goes back', () => {
  let ms = 1_700_000_000_000;
  const next = createUuidV7({ now: () => ms });
  const ids: string[] = [];
  for (let i = 0; i < 10_000; i++) ids.push(next()); // far more than 4096 in one ms
  ms -= 50; // clock step back
  for (let i = 0; i < 10; i++) ids.push(next());
  ms += 5000;
  ids.push(next());
  assert.ok(ids.every((id) => V7.test(id)));
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `${i}`);
  assert.equal(new Set(ids).size, ids.length);
});
