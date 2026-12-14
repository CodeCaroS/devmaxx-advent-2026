// Text rules shared by recording, indexing and querying. One place, so a term is
// spelled the same way when it is stored and when someone types its beginning.

/** Longest query or term, in UTF-16 units. Longer input is rejected, not cut. */
export const MAX_TERM = 64;

/** Canonical form: NFKC, lower case, no control characters, single spaces. */
export function normalise(input: string, keepTrailingSpace = false): string {
  const text = input
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFKC') // lower-casing can create decomposed forms again
    .replace(/\p{Cc}/gu, ' ')
    .replace(/[\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, '') // zero-width characters, lone surrogates, noncharacters
    .replace(/[\s\p{Z}]+/gu, ' ')
    .replace(/^ /, '');
  return keepTrailingSpace ? text : text.replace(/ $/, '');
}

// Letters that NFD does not take apart.
const SPECIAL: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ł: 'l', ı: 'i', þ: 'th' };

/** "münchen" -> "munchen", "café" -> "cafe". */
export const foldAccents = (text: string) =>
  text.replace(/[ßæœøđłıþ]/g, (c) => SPECIAL[c]).normalize('NFD').replace(/\p{M}/gu, '');

/** "münchen" -> "muenchen": how German is written without umlauts. */
export const foldGerman = (text: string) =>
  foldAccents(text.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue'));

/** Every spelling under which a term is found. Only umlaut words have two. */
export function searchKeys(term: string): string[] {
  const plain = foldAccents(term);
  const german = foldGerman(term);
  return plain === german ? [plain] : [plain, german];
}

/** What a typed prefix is looked up under. Typing "muenchen" or "munchen" both find "münchen". */
export const queryKey = (query: string) => foldAccents(normalise(query, true));

/**
 * Input that looks like an e-mail address, a phone number, an ID or a link is never recorded:
 * people paste such things into search boxes, and they must not turn up as suggestions for others.
 */
export const looksPrivate = (term: string) => /@|:\/\/|\d{6}|(?:\d\D?){9}/.test(term);

export type Blocklist = (term: string) => boolean;

/** One entry per line, `#` starts a comment. A single word blocks every term containing it as a word. */
export function createBlocklist(lines: string[]): Blocklist {
  const words = new Set<string>();
  const phrases: string[] = [];
  for (const line of lines) {
    const entry = foldAccents(normalise(line));
    if (!entry || line.trimStart().startsWith('#')) continue;
    if (entry.includes(' ')) phrases.push(` ${entry} `);
    else words.add(entry);
  }
  return (term) => {
    const key = ` ${foldAccents(normalise(term))} `;
    if (phrases.some((phrase) => key.includes(phrase))) return true;
    return key.trim().split(' ').some((word) => words.has(word));
  };
}
