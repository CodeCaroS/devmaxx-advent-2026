import { createApi, need } from './http.ts';
import type { Leaderboard } from './leaderboard.ts';
import { MAX_SCORE } from './order.ts';

const PLAYER = '([\\w-]{1,40})';
const SEASON = '(current|\\d{1,9})';

export function createApp({ leaderboard, health }: { leaderboard: Leaderboard; health: () => Promise<unknown> }) {
  const int = (query: URLSearchParams, name: string, fallback: number, min: number, max: number) => {
    const value = Number(query.get(name) ?? fallback);
    need(Number.isInteger(value) && value >= min && value <= max, `${name} must be ${min} to ${max}`);
    return value;
  };
  return createApi([
    ['GET', /^\/health$/, async () => (await health(), { body: { ok: true } })],
    // Only the game server may call this. A score that comes straight from a player's device is a wish, not a result.
    ['POST', /^\/scores$/, async ({ body }) => {
      const { player, score } = await body();
      need(typeof player === 'string' && new RegExp(`^${PLAYER}$`).test(player), 'player required');
      need(Number.isInteger(score) && (score as number) >= 0 && (score as number) <= MAX_SCORE, `score must be a whole number from 0 to ${MAX_SCORE}`);
      return { body: await leaderboard.submit(player, score as number) };
    }],
    ['GET', new RegExp(`^/seasons/${SEASON}/top$`), async ({ params, query }) => ({
      body: await leaderboard.top(params[0], int(query, 'limit', 10, 1, 100), int(query, 'offset', 0, 0, 1e9)),
    })],
    ['GET', new RegExp(`^/seasons/${SEASON}/players/${PLAYER}$`), async ({ params, query }) => ({
      body: await leaderboard.around(params[0], params[1], int(query, 'neighbours', 2, 0, 25)),
    })],
  ]);
}
