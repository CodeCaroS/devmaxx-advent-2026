import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { connectDatabase } from '../src/db.ts';
import { createFeed } from '../src/feed.ts';
import { connectRedisCache } from '../src/redis-store.ts';

// Needs Postgres and Redis: `docker compose --profile test run --rm --build test`
const { DATABASE_URL, REDIS_URL } = process.env;
const ids = (page: { items: { id: number }[] }) => page.items.map((p) => p.id);

test('with real Postgres and Redis', { skip: !DATABASE_URL || !REDIS_URL }, async (t) => {
  // Fresh schema and a fresh Redis database, so reruns and other tests do not interfere.
  const schema = `feed_${Date.now()}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = await connectDatabase(url.href, 6);
  const { cache, client } = connectRedisCache(REDIS_URL!, 2000);
  if (!client.isReady) await once(client, 'ready');
  await client.flushDb();
  t.after(async () => {
    client.destroy();
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const feed = createFeed({ db, cache, timelineCap: 10, authorCap: 10, batchSize: 2 });
  const drain = async () => {
    while (await feed.work());
  };

  await t.test('post and job are stored together, followers get the post in batches', async () => {
    for (const fan of [11, 12, 13, 14, 15, 16]) await feed.follow(fan, 1); // threshold 6: account 1 is a celebrity now
    for (const fan of [21, 22, 23, 24, 25]) await feed.follow(fan, 2); // normal account
    const p = await feed.post(2, 'normal');
    assert.equal(await db.backlog(), 1);
    await drain();
    assert.equal(await db.backlog(), 0);
    for (const fan of [21, 22, 23, 24, 25]) assert.deepEqual(await client.zRange(`tl:${fan}`, 0, -1), [String(p.id)]);
    assert.equal(feed.stats.fanoutBatches, 3, '5 followers in batches of 2, 2 and 1');
  });

  await t.test('the celebrity flag flips at the threshold, its posts are merged on read', async () => {
    const p = await feed.post(1, 'celebrity');
    await drain();
    assert.equal(await client.exists('tl:11'), 0, 'nothing pushed');
    assert.deepEqual(ids(await feed.read(11, null, 20)), [p.id]);
    assert.equal(await client.zScore('au:1', '0'), 0, 'author list was rebuilt and marked');
  });

  await t.test('a stalled database during a batch: posts stored afterwards stay', async () => {
    const slow = createFeed({ db, cache: { ...cache, write: async () => { throw new Error('cache down'); } }, batchSize: 2 });
    await db.createPost(2, 'job');
    const locker = new pg.Client(url.href);
    await locker.connect();
    await locker.query('BEGIN; LOCK TABLE follows');
    await assert.rejects(slow.work()); // the follower query and the ROLLBACK behind it both run into the time limit
    await locker.query('ROLLBACK');
    const posts = await Promise.all(Array.from({ length: 20 }, (_, i) => db.createPost(9, `kept ${i}`)));
    await admin.query(`UPDATE ${schema}.fanout_jobs SET retry_at = now()`);
    for (let i = 0; i < 12; i++) await slow.work().catch(() => {});
    const { rows } = await locker.query('SELECT count(*)::int AS n FROM posts WHERE id = ANY($1)', [posts.map((p) => p.id)]);
    await locker.end();
    assert.equal(rows[0].n, 20);
    await admin.query(`TRUNCATE ${schema}.fanout_jobs`);
  });

  await t.test('an owed backfill is done by a worker, once', async () => {
    await db.oweBackfill(77, 2);
    await db.oweBackfill(77, 2);
    await drain();
    assert.ok((await client.zCard('tl:77')) > 0);
    assert.equal((await admin.query(`SELECT 1 FROM ${schema}.backfills`)).rowCount, 0);
  });

  await t.test('losing the connection inside a transaction is an error, not the end of the process', async () => {
    await db.createPost(2, 'job');
    await assert.rejects(db.runFanoutBatch(2, async () => {
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND datname = current_database()");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }));
    await admin.query(`TRUNCATE ${schema}.fanout_jobs`);
  });

  await t.test('workers running in parallel handle every job exactly once', async () => {
    const before = feed.stats.fanoutBatches;
    for (let i = 0; i < 12; i++) await feed.post(2, `n${i}`);
    await Promise.all([drain(), drain(), drain(), drain()]);
    assert.equal(await db.backlog(), 0);
    assert.equal(feed.stats.fanoutBatches - before, 12 * 3, 'each job: 3 batches, none twice');
  });

  await t.test('a timeline is cut to its cap, keeps its marker and is not rebuilt again and again', async () => {
    assert.ok((await client.zCard('tl:21')) <= 11);
    await feed.read(21, null, 5); // builds the key (marker)
    const rebuilds = feed.stats.rebuilds;
    const page = await feed.read(21, null, 5);
    assert.equal(page.items.length, 5);
    await feed.read(21, null, 5);
    assert.equal(feed.stats.rebuilds, rebuilds, 'marker survives trimming');
    assert.equal(await client.zScore('tl:21', '0'), 0);
  });

  await t.test('delete and unfollow hide posts, a lost timeline is rebuilt', async () => {
    const p = await feed.post(2, 'to delete');
    await drain();
    assert.equal(await feed.remove(2, p.id), 'deleted');
    assert.ok(!ids(await feed.read(21, null, 20)).includes(p.id));
    assert.equal(await feed.unfollow(21, 2), true);
    assert.deepEqual(ids(await feed.read(21, null, 20)), []);
    await client.flushDb();
    assert.deepEqual(ids(await feed.read(11, null, 20)).length, 1, 'celebrity post is back after Redis lost everything');
  });

  await t.test('feed pages equal the pure database path', async () => {
    await feed.follow(31, 2);
    await feed.follow(31, 1);
    await drain();
    const viaCache = ids(await feed.read(31, null, 50));
    const viaDb = ids(await feed.read(31, null, 50, 'db'));
    assert.deepEqual(viaCache.slice(0, 10), viaDb.slice(0, 10), 'same newest posts; the timeline is capped, the database path is not');
  });
});

test('replicas starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const schema = `start_${Date.now()}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const replicas = await Promise.all(Array.from({ length: 8 }, () => connectDatabase(url.href, 1000)));
  await Promise.all(replicas.map((db) => db.close()));
});
