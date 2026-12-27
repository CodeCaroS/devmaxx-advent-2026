import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createClient } from 'redis';
import { connectBoard } from '../src/board.ts';
import { createLeaderboard } from '../src/leaderboard.ts';
import { connect } from '../src/pg.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema } from './helpers.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;
const options = { skip: !DATABASE_URL || !REDIS_URL };
const WEEK = 7 * 86_400;

async function start(t: TestContext) {
  const db = await connect(await freshSchema(t), SCHEMA);
  const prefix = `t${Date.now()}${Math.random()}:`;
  const board = connectBoard(REDIS_URL!, prefix);
  const redis = createClient({ url: REDIS_URL });
  await Promise.all([board.ready, redis.connect()]);
  const wipe = async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(keys);
  };
  t.after(async () => {
    await wipe();
    redis.destroy();
    board.close();
    await db.close();
  });
  const store = createStore(db, WEEK);
  return { db, board, redis, store, wipe, leaderboard: createLeaderboard(store, board, { seasonSeconds: WEEK, page: 100 }) };
}

test('top, own rank and neighbours', options, async (t) => {
  const { leaderboard } = await start(t);
  for (let i = 1; i <= 20; i++) await leaderboard.submit(`p${i}`, i * 10);
  const top = await leaderboard.top('current', 3, 0);
  assert.deepEqual([top.total, top.rows], [20, [{ rank: 1, player: 'p20', score: 200 }, { rank: 2, player: 'p19', score: 190 }, { rank: 3, player: 'p18', score: 180 }]]);
  const me = await leaderboard.around('current', 'p10', 2);
  assert.deepEqual([me.me.rank, me.neighbours.map((r) => r.player)], [11, ['p12', 'p11', 'p10', 'p9', 'p8']]);
  assert.deepEqual((await leaderboard.around('current', 'p20', 2)).neighbours.map((r) => r.rank), [1, 2, 3], 'at the top nobody stands above');
  await assert.rejects(leaderboard.around('current', 'nobody', 2), { status: 404 });
});

test('only the best score counts, also when 50 arrive at once', options, async (t) => {
  const { leaderboard, db } = await start(t);
  await Promise.all(Array.from({ length: 50 }, (_, i) => leaderboard.submit('ann', (i * 37) % 50)));
  assert.equal((await leaderboard.submit('ann', 49)).improved, false, 'the same score again is not better');
  assert.equal((await leaderboard.around('current', 'ann', 0)).me.score, 49);
  assert.equal((await db.query('SELECT score FROM scores')).rows[0].score, 49);
});

test('same score: whoever was first stays above, also after a rebuild', options, async (t) => {
  const { leaderboard, store, db, wipe } = await start(t);
  const season = await store.season();
  await db.query(`INSERT INTO scores SELECT $1::int, p, 500, to_timestamp($1::int::float8 * ${WEEK}) + s * interval '1 second' FROM (VALUES ('late', 30), ('first', 10), ('middle', 20)) x(p, s)`, [season]);
  const names = async () => (await leaderboard.top('current', 10, 0)).rows.map((r) => r.player);
  assert.deepEqual(await names(), ['first', 'middle', 'late']);
  await wipe();
  assert.deepEqual(await names(), ['first', 'middle', 'late']);
});

test('Redis is emptied: the next question gets the complete ranking, never a part', options, async (t) => {
  const { leaderboard, db, store, wipe } = await start(t);
  await db.query(`INSERT INTO scores SELECT $1, 'p' || n, n, now() - interval '1 hour' FROM generate_series(1, 1000) n`, [await store.season()]);
  await leaderboard.tick();
  await wipe();
  await leaderboard.submit('new', 5000);
  const answers = await Promise.all(Array.from({ length: 10 }, () => leaderboard.top('current', 2, 0)));
  for (const a of answers) assert.deepEqual([a.total, a.rows.map((r) => r.player)], [1001, ['new', 'p1000']]);
});

test('an update that never reached Redis arrives with the next sync', options, async (t) => {
  const { leaderboard, store } = await start(t);
  await leaderboard.submit('ann', 10);
  await leaderboard.tick();
  await store.submit('ann', 99); // Postgres only, as if Redis had not answered
  await leaderboard.tick();
  assert.equal((await leaderboard.around('current', 'ann', 0)).me.score, 99);
});

test('a new season starts empty, the old one can still be read', options, async (t) => {
  const { leaderboard, store, db } = await start(t);
  const season = await store.season();
  await leaderboard.submit('ann', 10);
  await db.query(`INSERT INTO scores VALUES ($1, 'old', 7, now() - interval '7 days')`, [season - 1]);
  assert.deepEqual((await leaderboard.top(String(season - 1), 10, 0)).rows.map((r) => r.player), ['old']);
  assert.deepEqual((await leaderboard.top('current', 10, 0)).rows.map((r) => r.player), ['ann']);
  assert.equal((await leaderboard.top(String(season - 2), 10, 0)).total, 0);
  await db.query(`INSERT INTO scores VALUES ($1, 'last second', 9, now())`, [season - 1]); // stored just before the change, never sent to Redis
  await leaderboard.tick();
  assert.equal((await leaderboard.top(String(season - 1), 10, 0)).rows[0].player, 'last second');
  await assert.rejects(leaderboard.top(String(season + 1), 10, 0), { status: 404 });
});

test('Redis is emptied while the ranking is being brought up to date: a part is never taken for the whole', options, async (t) => {
  const { board, db, store, wipe } = await start(t);
  const season = await store.season();
  await db.query(`INSERT INTO scores SELECT $1, 'p' || n, n, now() - interval '1 hour' FROM generate_series(1, 1000) n`, [season]);
  // Wipes at every moment of a round: before, between and after the steps.
  for (let at = 1; at <= 6; at++) {
    let step = 0;
    const strike = async <T>(result: Promise<T>) => {
      const value = await result;
      if (++step === at) await wipe();
      return value;
    };
    const shaky = { ...store, now: () => strike(store.now()), changedSince: (...args: Parameters<typeof store.changedSince>) => strike(store.changedSince(...args)) };
    const leaderboard = createLeaderboard(shaky, board, { seasonSeconds: WEEK, page: 300 });
    await leaderboard.tick().catch(() => {});
    assert.equal((await leaderboard.top('current', 1, 0)).total, 1000, `wiped at step ${at}`);
    await createLeaderboard(store, board, { seasonSeconds: WEEK }).tick();
  }
});

test('Redis is full: old seasons give way, the running one goes on', options, async (t) => {
  const { board, redis, db, store, wipe } = await start(t);
  const leaderboard = createLeaderboard(store, board, { seasonSeconds: WEEK });
  const season = await store.season();
  await db.query(`INSERT INTO scores SELECT s, 'player-with-a-long-name-' || n, n, now() - interval '1 hour' FROM generate_series(1, 30000) n, unnest(ARRAY[$1::int - 3, $1::int - 2]) s`, [season]);
  await leaderboard.submit('ann', 10);
  await leaderboard.tick();
  const { maxmemory } = await redis.configGet('maxmemory');
  const used = async () => Number(/used_memory:(\d+)/.exec(await redis.info('memory'))![1]);
  const before = await used();
  await leaderboard.top(String(season - 2), 1, 0);
  const after = await used();
  const quiet = console.error;
  console.error = () => {};
  t.after(() => void (console.error = quiet));
  try {
    await redis.configSet('maxmemory', String(Math.ceil(after + (after - before) / 2))); // no room for a second old season
    await assert.rejects(leaderboard.top(String(season - 3), 1, 0), { status: 503 });
    assert.equal((await board.top(season - 3, 1)).total, 0, 'the half board is gone');
    await redis.configSet('maxmemory', String(1)); // nothing can be written any more
    await store.submit('bob', 20);
    await assert.rejects(leaderboard.tick(), /OOM/);
    assert.equal(await board.synced(season - 2), null);
  } finally {
    await redis.configSet('maxmemory', maxmemory);
  }
  await leaderboard.tick();
  assert.equal((await leaderboard.top('current', 1, 0)).rows[0].player, 'bob');
  await wipe();
});

test('Redis hangs: a score is accepted all the same, within a moment', options, async (t) => {
  const { leaderboard, redis, db } = await start(t);
  await redis.sendCommand(['CLIENT', 'PAUSE', '2500', 'ALL']);
  const began = Date.now();
  assert.equal((await leaderboard.submit('ann', 10)).improved, true);
  assert.ok(Date.now() - began < 2000);
  assert.equal((await db.query('SELECT 1 FROM scores')).rowCount, 1);
});
