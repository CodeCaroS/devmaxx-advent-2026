import { createCipheriv, createHmac } from 'node:crypto';

export interface Card {
  from: string;
  text: string;
}

/** Every wave has one key. It is calculated, not stored, so no database is needed at midnight. */
export const keyOf = (secret: string, opensAt: number) => createHmac('sha256', secret).update(`wave:${opensAt}`).digest();

/**
 * Locks a card until its wave. The result can go to anybody at any time. It is base64 of 12 bytes nonce, the
 * encrypted text and 16 bytes check value, as WebCrypto wants it. The same card always gives the same result,
 * so a repeated request can be told from a different card with the same id.
 */
export function seal(secret: string, id: string, opensAt: number, { from, text }: Card) {
  const plain = Buffer.from(JSON.stringify({ from, text }));
  // Filled up with spaces, so that the length does not tell how long the greeting is.
  const padded = Buffer.alloc(Math.ceil(plain.length / 256) * 256, ' ');
  plain.copy(padded);
  const nonce = createHmac('sha256', secret).update(`card:${id}`).digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(secret, opensAt), nonce);
  return Buffer.concat([nonce, cipher.update(padded), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
