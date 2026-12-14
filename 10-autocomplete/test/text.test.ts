import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBlocklist, foldAccents, looksPrivate, normalise, queryKey, searchKeys } from '../src/text.ts';

test('normalise: case, NFKC, whitespace, control and zero-width characters', () => {
  assert.equal(normalise('  MÜNCHEN \t Wetter\n'), 'münchen wetter');
  assert.equal(normalise('ＡＢＣ　１２３'), 'abc 123'); // full-width letters and ideographic space
  assert.equal(normalise('mu\u0308nchen'), 'münchen'); // decomposed ü becomes the composed one
  assert.equal(normalise('a\u200Bb\u00ADc'), 'abc'); // zero-width space, soft hyphen
  assert.equal(normalise('x\u0000y'), 'x y');
  assert.equal(normalise('ab\ud800'), 'ab'); // lone surrogate
  assert.equal(normalise('wetter '), 'wetter');
  assert.equal(normalise('wetter ', true), 'wetter '); // a typed space ends the word, so it matters in a prefix
  assert.equal(normalise('   '), '');
});

test('"munchen" and "muenchen" both find "München"; so does "München"', () => {
  assert.deepEqual(searchKeys('münchen'), ['munchen', 'muenchen']);
  assert.deepEqual(searchKeys('straße'), ['strasse']);
  assert.deepEqual(searchKeys('café'), ['cafe']);
  assert.deepEqual(searchKeys('berlin'), ['berlin']);
  for (const typed of ['munchen', 'MUENCHEN', 'München', 'muen', 'mün']) {
    const key = queryKey(typed);
    assert.ok(searchKeys('münchen').some((k) => k.startsWith(key)), typed);
  }
  assert.equal(foldAccents('Łódź œuvre'.toLowerCase()), 'lodz oeuvre');
});

test('input that looks like personal data is recognised', () => {
  for (const text of ['max@example.com', 'https://example.com/x', '0171 1234567', '123456', 'anna 1234 5678 9']) assert.ok(looksPrivate(text), text);
  for (const text of ['iphone 15 pro 256gb', 'wetter münchen', 'a380 test']) assert.ok(!looksPrivate(text), text);
});

test('blocklist: words, phrases, accents, comments', () => {
  const blocked = createBlocklist(['# comment', '', 'Casino', 'Gratis Geld', 'Café']);
  assert.ok(blocked('online casino'));
  assert.ok(blocked('CASINO bonus'));
  assert.ok(blocked('cafe')); // accent folded
  assert.ok(blocked('hier gratis geld holen'));
  assert.ok(!blocked('casinoroyale')); // whole words only
  assert.ok(!blocked('gratis wetter'));
  assert.ok(!blocked('comment'));
});
