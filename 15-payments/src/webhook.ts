import { createHmac, timingSafeEqual } from 'node:crypto';

// Signed over time and content, so a recorded message cannot be replayed later or changed.
export function sign(secret: string, body: string, seconds: number) {
  return `t=${seconds},v1=${createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex')}`;
}

export function verify(secret: string, body: string, header: string | undefined, nowMs: number, toleranceS = 300) {
  const match = header?.match(/^t=(\d{1,12}),v1=([0-9a-f]{64})$/);
  if (!match || Math.abs(nowMs / 1000 - Number(match[1])) > toleranceS) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}
