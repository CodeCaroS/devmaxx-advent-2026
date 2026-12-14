import { createHmac, timingSafeEqual } from 'node:crypto';

/** q = place in the queue, a = admission to buy. The type is signed, so one cannot be used as the other. */
export type Claims = { t: 'q' | 'a'; v: string; exp: number };

const mac = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest('base64url');

export function sign(claims: Claims, secret: string): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${mac(body, secret)}`;
}

/** Returns the claims, or null for anything forged, malformed, of the wrong type or expired. */
export function verify(token: string, secret: string, type: Claims['t'], nowMs: number): Claims | null {
  const [body, signature, ...rest] = token.split('.');
  if (!body || !signature || rest.length) return null;
  const expected = Buffer.from(mac(body, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    const valid = claims.t === type && typeof claims.v === 'string' && Number.isFinite(claims.exp);
    return valid && claims.exp > nowMs ? claims : null;
  } catch {
    return null;
  }
}
