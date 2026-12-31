// Everything a card needs between the link and the greeting. Used by the page and by the load script.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Asks until there is an answer. Waits longer each time and never exactly as long as the others. */
export async function patient(ask, tries = 30) {
  for (let i = 0; ; i++) {
    const res = await ask().catch(() => null);
    // 403: the server's midnight is not here yet. 5xx: too busy or gone for a moment.
    if (res && res.status !== 403 && res.status !== 429 && res.status < 500) return res;
    if (i + 1 >= tries) throw new Error('Der Server antwortet nicht.');
    await sleep(Math.min(250 * 2 ** i, 8000) * (0.5 + Math.random()));
  }
}

/** How far the server's clock is ahead of this one. The fastest of a few answers is the most exact. */
export async function clockOffset(base = '') {
  let best = { took: Infinity, offset: 0 };
  for (let i = 0; i < 4; i++) {
    const asked = Date.now();
    const res = await fetch(`${base}/now`, { cache: 'no-store' }).catch(() => null);
    if (!res?.ok) continue;
    const server = Number(await res.text()) * 1000;
    const took = Date.now() - asked;
    if (took < best.took) best = { took, offset: server - (asked + took / 2) };
  }
  return best.offset;
}

export async function fetchKey(opensAt, base = '') {
  const res = await patient(() => fetch(`${base}/keys/${opensAt}`));
  if (!res.ok) throw new Error('Der Schlüssel fehlt.');
  return (await res.json()).key;
}

/** The card has been here for a long time. Only the key was missing. */
export async function open(sealed, key) {
  const box = bytes(sealed);
  const secret = await crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.subarray(0, 12) }, secret, box.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

/** 128 random bits: the link is the only way to a card, and sending twice makes one card. */
export const newId = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replaceAll('+', '-').replaceAll('/', '_');
