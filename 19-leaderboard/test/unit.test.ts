import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Leaderboard } from '../src/leaderboard.ts';
import { MAX_SCORE, MAX_SEASON_DAYS, pack, scoreOf } from '../src/order.ts';
import { createApp } from '../src/server.ts';
import { serve } from './helpers.ts';

test('packed order: score first, then who was earlier; exact up to the limits', () => {
  const last = MAX_SEASON_DAYS * 86_400;
  assert.ok(pack(100, 50) > pack(100, 51));
  assert.ok(pack(101, last) > pack(100, 0));
  assert.ok(pack(MAX_SCORE, 0) <= Number.MAX_SAFE_INTEGER);
  assert.ok(pack(MAX_SCORE, 1) < pack(MAX_SCORE, 0), 'one second still counts at the highest score');
  for (const score of [0, 1, 99_999, MAX_SCORE]) for (const s of [0, 1, last]) assert.equal(scoreOf(pack(score, s)), score);
});

test('HTTP: checks', async (t) => {
  const leaderboard = { submit: async () => ({ improved: true }), top: async (...args: unknown[]) => ({ args }) } as unknown as Leaderboard;
  const call = await serve(t, createApp({ leaderboard, health: async () => {} }));
  for (const body of [{ player: 'a b', score: 1 }, { player: 'a' }, { player: 'a', score: -1 }, { player: 'a', score: 1.5 }, { player: 'a', score: MAX_SCORE + 1 }]) {
    assert.equal((await call('POST', '/scores', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call('POST', '/scores', { player: 'a', score: MAX_SCORE })).status, 200);
  assert.equal((await call('GET', '/seasons/current/top?limit=1000')).status, 400);
  assert.equal((await call('GET', '/seasons/next/top')).status, 404);
  assert.deepEqual((await call('GET', '/seasons/3/top?offset=20')).body.args, ['3', 10, 20]);
});
