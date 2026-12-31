import { createHash } from 'node:crypto';

/** One token is one word with the space before it. Real models cut words into smaller pieces, about 3 for 2 words. */
export const tokenize = (text: string): string[] => text.match(/\s*\S+/g) ?? [];

const WORDS = 'der Schnee fällt leise auf die Stadt und wir trinken Tee am Fenster während draußen Lichter leuchten dann kommt ein Zug vorbei bis alle Gäste wieder nach Hause gehen'.split(' ');

/**
 * Stands in for the language model. The answer depends on the prompt alone, word by word. So another GPU
 * continues exactly where the first one stopped, and a test can check every word.
 */
export function createAnswer(prompt: string[]) {
  const seed = createHash('sha256').update(prompt.join('')).digest();
  const length = 30 + (seed.readUInt32LE(0) % 270);
  return {
    length,
    /** The word at this place, or null at the end. */
    at(index: number): string | null {
      if (index >= length) return null;
      const word = WORDS[(seed[index % 32] + index * 7) % WORDS.length];
      return (index ? ' ' : '') + word + (index % 12 === 11 || index === length - 1 ? '.' : '');
    },
  };
}
