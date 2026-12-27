import { setTimeout as sleep } from 'node:timers/promises';
import type { Board, Lock } from './board.ts';
import { HttpError } from './http.ts';
import type { Store } from './store.ts';

const DAY = 86_400;

export function createLeaderboard(store: Store, board: Board, { seasonSeconds, page = 5000 }: { seasonSeconds: number; page?: number }) {
  /**
   * Brings Redis up to date from Postgres. This one function covers a lost update, an outage of Redis and an
   * empty Redis: the marker says how far back to look, and no marker means from the beginning.
   */
  async function sync(season: number, current: number, lock: Lock) {
    const since = await board.synced(season);
    const until = await store.now(); // before reading: what is written meanwhile belongs to the next round
    try {
      for (let after = ''; ; ) {
        const entries = await store.changedSince(season, since, after, page);
        if (!(await lock.extend())) throw new Error('Redis was emptied meanwhile');
        await board.put(season, entries);
        if (entries.length < page) break;
        after = entries.at(-1)!.player;
      }
      // A finished season is only a visitor in Redis and may leave after an hour.
      if (!(await board.setSynced(season, lock.token, until, season === current ? Math.ceil(seasonSeconds) + DAY : 3600))) throw new Error('Redis was emptied meanwhile');
    } catch (error) {
      // Half a board without marker would never be shown, but it would stay and take up memory.
      if (!since) await board.discard(season, lock.token).catch(() => {});
      throw error;
    }
  }

  /** Never shows half a ranking: without the marker the board is built first. */
  async function ensure(season: number, current: number, waitMs = 2000) {
    for (const end = Date.now() + waitMs; !(await board.synced(season)); ) {
      const lock = await board.lock(season, 60_000);
      if (lock) {
        const work = sync(season, current, lock).catch(async (error) => {
          console.error('Rebuild failed:', error.message);
          await sleep(50);
        }).finally(() => lock.release().catch(() => {})); // else it runs out by itself
        await Promise.race([work, sleep(waitMs)]);
      } else await sleep(50);
      if (Date.now() > end && !(await board.synced(season))) throw new HttpError(503, 'The ranking is being rebuilt, try again shortly');
    }
  }

  async function resolve(name: string) {
    const current = await store.season();
    const season = name === 'current' ? current : Number(name);
    if (season > current) throw new HttpError(404, 'This season has not started');
    await ensure(season, current);
    return season;
  }

  async function update(current: number) {
    // The season before too: its last scores may have missed Redis just before the change.
    const seasons = (await board.synced(current - 1)) ? [current, current - 1] : [current];
    for (const season of seasons) {
      const lock = await board.lock(season, 60_000);
      if (lock) await sync(season, current, lock).finally(() => lock.release().catch(() => {}));
    }
  }

  return {
    async submit(player: string, score: number) {
      const result = await store.submit(player, score);
      // The score is safe in Postgres. If Redis does not answer, the next sync brings it over.
      if (result.improved) await board.put(result.season, [result.entry]).catch(() => {});
      return { improved: result.improved };
    },
    async top(name: string, limit: number, offset: number) {
      const season = await resolve(name);
      return { season, ...(await board.top(season, limit, offset)) };
    },
    async around(name: string, player: string, each: number) {
      const season = await resolve(name);
      const found = await board.around(season, player, each);
      if (!found) throw new HttpError(404, 'No score in this season');
      return { season, ...found };
    },
    /** Runs every second. */
    async tick() {
      const current = await store.season();
      try {
        await update(current);
      } catch (error) {
        // Redis refuses to grow. Old seasons can be rebuilt when somebody asks again, the next round then has room.
        if ((error as Error).message.includes('OOM')) await board.dropOthers(current);
        throw error;
      }
    },
  };
}
export type Leaderboard = ReturnType<typeof createLeaderboard>;
