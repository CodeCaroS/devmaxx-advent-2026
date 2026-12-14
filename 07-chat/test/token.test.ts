import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueToken, verifyToken } from '../src/token.ts';

test('token: valid, tampered, expired, other secret', () => {
  const token = issueToken('s1', 'alice.smith', 1000, 500);
  assert.equal(verifyToken('s1', token, 1400), 'alice.smith');
  assert.equal(verifyToken('s1', token, 1500), null);
  assert.equal(verifyToken('s2', token, 1400), null);
  assert.equal(verifyToken('s1', token.replace('alice', 'bob'), 1400), null);
  assert.equal(verifyToken('s1', token.replace('.1500.', '.9999.'), 1400), null);
  for (const junk of ['', 'a', 'a.b', 'a.b.c', '..']) assert.equal(verifyToken('s1', junk, 0), null);
});
