import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakes } from './fakes.ts';

const ids = (page: { items: { id: number }[] }) => page.items.map((p) => p.id);

test('a post reaches followers through the worker, the author sees it at once', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  await feed.read(2, null, 20); // builds the timeline of 2 (an unbuilt one would be rebuilt from Postgres, post included)
  const first = await feed.post(1, 'hello');
  assert.deepEqual(ids(await feed.read(1, null, 20)), [first.id], 'author: no worker needed');
  assert.deepEqual(ids(await feed.read(2, null, 20)), [], 'follower: not pushed yet');
  await f.drain(feed);
  assert.deepEqual(ids(await feed.read(2, null, 20)), [first.id]);
});

test('a celebrity post is not fanned out but is merged on read', async () => {
  const f = fakes(3);
  const feed = f.make();
  for (const fan of [10, 11, 12]) await feed.follow(fan, 1); // third follower makes 1 a celebrity
  const p = await feed.post(1, 'big news');
  await f.drain(feed);
  assert.equal(feed.stats.pushedTimelines, 0);
  assert.ok([10, 11, 12].every((u) => !f.sets.get(`tl:${u}`)?.ids.has(p.id)), 'no follower timeline received the post');
  assert.deepEqual(ids(await feed.read(11, null, 20)), [p.id]);
});

test('crossing the threshold loses no post and shows none twice', async () => {
  const f = fakes(3);
  const feed = f.make();
  await feed.follow(10, 1);
  await feed.follow(11, 1);
  const before = await feed.post(1, 'pushed: job waits while the account crosses'); // normal at this moment
  await feed.follow(12, 1); // now a celebrity
  const after = await feed.post(1, 'pulled');
  const stillPending = await feed.read(10, null, 20);
  assert.deepEqual(ids(stillPending), [after.id, before.id].sort((a, b) => b - a), 'pull path alone already has both');
  await f.drain(feed); // the old job pushes `before` into timelines that also get `after` by merge
  for (const fan of [10, 11, 12]) assert.deepEqual(ids(await feed.read(fan, null, 20)), [after.id, before.id]);
  f.sets.clear(); // and after a full rebuild from Postgres
  for (const fan of [10, 11, 12]) assert.deepEqual(ids(await feed.read(fan, null, 20)), [after.id, before.id]);
});

test('cursor pages stay stable while new posts arrive', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  const all: number[] = [];
  for (let i = 0; i < 30; i++) all.push((await feed.post(1, `p${i}`)).id);
  await f.drain(feed);
  const seen: number[] = [];
  let cursor: number | null = null;
  do {
    const page: Awaited<ReturnType<typeof feed.read>> = await feed.read(2, cursor, 7);
    seen.push(...ids(page));
    cursor = page.nextCursor;
    await feed.post(1, 'arrives between pages'); // would shift an offset
    await f.drain(feed);
  } while (cursor !== null);
  assert.deepEqual(seen, all.toReversed(), 'every old post once, in order, none of the new ones');
});

test('page bodies are loaded in one query, not one per post', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  for (let i = 0; i < 20; i++) await feed.post(1, `p${i}`);
  await f.drain(feed);
  f.calls.hydrate = 0;
  assert.equal((await feed.read(2, null, 20)).items.length, 20);
  assert.equal(f.calls.hydrate, 1);
});

test('a deleted post vanishes from feeds without touching their timelines', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  const keep = await feed.post(1, 'keep');
  const gone = await feed.post(1, 'delete me');
  await f.drain(feed);
  const writes = f.control.writes;
  assert.equal(await feed.remove(2, gone.id), 'forbidden');
  assert.equal(await feed.remove(1, gone.id), 'deleted');
  assert.equal(await feed.remove(1, gone.id), 'missing');
  assert.ok(f.sets.get('tl:2')!.ids.has(gone.id), 'the follower timeline still holds the id');
  assert.equal(f.control.writes, writes, 'no timeline was rewritten');
  assert.deepEqual(ids(await feed.read(2, null, 20)), [keep.id]);
});

test('a page is refilled when deleted posts leave gaps', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  const made: number[] = [];
  for (let i = 0; i < 12; i++) made.push((await feed.post(1, `p${i}`)).id);
  await f.drain(feed);
  for (const id of made.slice(4)) await feed.remove(1, id); // the 8 newest are gone
  assert.deepEqual(ids(await feed.read(2, null, 4)), made.slice(0, 4).reverse());
});

test('unfollow hides posts at once, a new follow brings recent ones back', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  const p = await feed.post(1, 'x');
  await f.drain(feed);
  assert.equal(await feed.unfollow(2, 1), true);
  assert.deepEqual(ids(await feed.read(2, null, 20)), []);
  assert.equal(await feed.unfollow(2, 1), false);
  assert.equal(await feed.follow(2, 1), true);
  assert.equal(await feed.follow(2, 1), false, 'second follow changes nothing');
  assert.deepEqual(ids(await feed.read(2, null, 20)), [p.id]);
});

test('a failed fan-out batch is repeated and nobody gets the post twice or never', async () => {
  const f = fakes();
  const feed = f.make({ batchSize: 2 });
  for (const fan of [11, 12, 13, 14, 15]) await feed.follow(fan, 1);
  const p = await feed.post(1, 'x');
  f.control.writes = 0;
  f.control.failWrites = 4; // author lists (2 writes) and the first follower batch pass, the second batch fails
  await assert.rejects(f.drain(feed), /write failed/);
  assert.equal(f.jobs.size, 1, 'the job is still there');
  f.control.failWrites = 0;
  await f.drain(feed);
  assert.equal(f.jobs.size, 0);
  for (const fan of [11, 12, 13, 14, 15]) assert.deepEqual([...f.sets.get(`tl:${fan}`)!.ids], [p.id]);
});

test('two workers never take the same job', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  for (let i = 0; i < 10; i++) await feed.post(1, `p${i}`);
  const before = feed.stats.fanoutBatches;
  await Promise.all([f.drain(feed), f.drain(feed), f.drain(feed)]);
  assert.equal(feed.stats.fanoutBatches - before, 10, 'one batch per job, not more');
});

test('missing timeline is rebuilt from Postgres once', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  const p = await feed.post(1, 'x');
  await f.drain(feed);
  f.sets.clear(); // Redis restarted empty
  f.calls.timelineIds = 0;
  assert.deepEqual(ids(await feed.read(2, null, 20)), [p.id]);
  assert.deepEqual(ids(await feed.read(2, null, 20)), [p.id]);
  assert.equal(f.calls.timelineIds, 1);
});

test('with Redis down, reads come from Postgres and posting still works', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  f.control.down = true;
  const p = await feed.post(1, 'while redis is down');
  assert.deepEqual(ids(await feed.read(2, null, 20)), [p.id]);
  assert.equal(feed.stats.fallbacks, 1);
  assert.equal(feed.stats.cacheErrors, 2);
  f.control.down = false;
  await f.drain(feed);
  assert.deepEqual(ids(await feed.read(2, null, 20)), [p.id], 'the durable job caught the timelines up');
  assert.equal(f.calls.feedFromDb, 1);
});

test('the database path pages with the same cursor', async () => {
  const f = fakes();
  const feed = f.make();
  await feed.follow(2, 1);
  for (let i = 0; i < 5; i++) await feed.post(1, `p${i}`);
  const a = await feed.read(2, null, 3, 'db');
  const b = await feed.read(2, a.nextCursor, 3, 'db');
  assert.deepEqual([...ids(a), ...ids(b)], [5, 4, 3, 2, 1]);
  assert.equal(b.nextCursor, null);
});

test('following while the cache is down: the first posts are added later, also to a timeline that counts as complete', async () => {
  const { make, control, drain } = fakes();
  const feed = make();
  const post = await feed.post(2, 'older than the follow');
  await drain(feed);
  assert.deepEqual((await feed.read(1, null, 10)).items, [], 'built and empty');
  control.down = true;
  assert.equal(await feed.follow(1, 2), true);
  control.down = false;
  await drain(feed);
  assert.deepEqual((await feed.read(1, null, 10)).items.map((p) => p.id), [post.id]);
});
