import { createHmac, timingSafeEqual } from 'node:crypto';

// Token: user.expiresAtMs.signature, signature = HMAC-SHA256 over "user.expiresAtMs".
const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');

export function issueToken(secret: string, user: string, nowMs: number, ttlMs = 3600_000) {
  const payload = `${user}.${nowMs + ttlMs}`;
  return `${payload}.${sign(secret, payload)}`;
}

export function verifyToken(secret: string, token: string, nowMs: number): string | null {
  const parts = token.split('.');
  // User ids may contain dots, so the signature is the last part and the expiry the one before.
  if (parts.length < 3) return null;
  const signature = parts.pop()!;
  const expires = Number(parts[parts.length - 1]);
  const payload = parts.join('.');
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (!Number.isFinite(expires) || expires <= nowMs) return null;
  return parts.slice(0, -1).join('.');
}
