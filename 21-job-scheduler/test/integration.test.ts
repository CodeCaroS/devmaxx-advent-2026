import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHandlers, HANDLERS_SCHEMA } from '../src/handlers.ts';
import { connect } from '../src/pg.ts';
import { createQueue, SCHEMA } from '../src/queue.ts';
import { createApp } from '../src/server.ts';
import { createWorker } from '../src/worker.ts';
import { freshSchema, serve, sleep } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };
async function start(t: TestContext) {
  const db = await connect(await freshSchema(t), SCHEMA + HANDLERS_SCHEMA, 20);
  t.after(() => db.close());
  return { db, queue: createQueue(db) };
}

test('eight workers, 400 jobs: each runs exactly once, the oldest first', options, async (t) => {
  const { db, queue } = await start(t);
  for (let i = 0; i < 400; i++) await queue.enqueue({ handler: 'email', payload: { to: i } });
  const [first] = await queue.claim('w', 1, 60_000);
  assert.equal((first.payload as any).to, 0);
  await queue.done(first);
  const claimed = await Promise.all(Array.from({ length: 8 }, async (_, w) => {
    const mine: string[] = [];
    for (let jobs; (jobs = await queue.claim(`w${w}`, 7, 60_000)).length; ) for (const j of jobs) mine.push(j.id), await queue.done(j);
    return mine;
  }));
  assert.equal(new Set(claimed.flat()).size, 399);
  assert.equal(claimed.flat().length, 399);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE status = 'done' AND attempt = 1`)).rows[0].n, 400);
});

test('a worker disappears: the job is rescued, and the old worker can no longer finish it', options, async (t) => {
  const { queue } = await start(t);
  const { id } = await queue.enqueue({ handler: 'email', payload: {} });
  const [dead] = await queue.claim('dead', 1, 50);
  assert.equal(await queue.rescue(), 0, 'the lease still runs');
  await sleep(80);
  assert.equal(await queue.rescue(), 1);
  const [again] = await queue.claim('alive', 1, 60_000);
  assert.deepEqual([again.id, again.attempt], [id, 2]);
  assert.equal((await queue.heartbeat([dead], 1000)).size, 0);
  assert.equal(await queue.done(dead), false);
  await queue.failed(dead, 'late', 0);
  assert.equal((await queue.get(id)).status, 'running');
  assert.equal(await queue.done(again), true);
});

test('heartbeats keep a long job, however short the lease', options, async (t) => {
  const { queue } = await start(t);
  await queue.enqueue({ handler: 'email', payload: {} });
  const [job] = await queue.claim('w', 1, 150);
  for (let i = 0; i < 6; i++) {
    await sleep(50);
    assert.equal((await queue.heartbeat([job], 150)).size, 1);
    assert.equal(await queue.rescue(), 0);
  }
});

test('failing jobs come back until they are dead; a human can start them again', options, async (t) => {
  const { queue } = await start(t);
  const { id } = await queue.enqueue({ handler: 'webhook', payload: {}, maxAttempts: 3 });
  for (let i = 1; i <= 3; i++) await queue.failed((await queue.claim('w', 1, 1000))[0], `no ${i}`, 0);
  const job = await queue.get(id);
  assert.deepEqual([job.status, job.attempt, job.error], ['dead', 3, 'no 3']);
  assert.equal((await queue.claim('w', 1, 1000)).length, 0);
  assert.equal(await queue.retryDead(id), true);
  assert.equal(await queue.retryDead(id), false);
  assert.equal((await queue.claim('w', 1, 1000))[0].attempt, 4);
});

test('a due schedule becomes one job, though five workers plan at once; missed times are not caught up one by one', options, async (t) => {
  const { db, queue } = await start(t);
  await queue.setSchedule({ name: 'report', cron: '* * * * *', zone: 'UTC', handler: 'report', payload: {} });
  await db.query(`UPDATE schedules SET next_at = date_trunc('minute', now()) - interval '3 hours'`);
  await Promise.all(Array.from({ length: 5 }, () => queue.plan()));
  const { rows } = await db.query('SELECT key FROM jobs');
  assert.equal(rows.length, 1);
  assert.match(rows[0].key, /^report@/);
  assert.ok((await queue.schedules())[0].nextAt > new Date());
});

test('the same schedule set again keeps a run that is due; a changed one starts anew', options, async (t) => {
  const { db, queue } = await start(t);
  const report = { name: 'report', cron: '0 3 * * *', zone: 'UTC', handler: 'report', payload: {} };
  await queue.setSchedule(report);
  const { rows } = await db.query(`UPDATE schedules SET next_at = date_trunc('minute', now()) - interval '5 minutes' RETURNING next_at`);
  assert.deepEqual(await queue.setSchedule({ ...report, payload: { v: 2 } }), rows[0].next_at);
  assert.equal(await queue.plan(), 1);
  assert.deepEqual((await db.query('SELECT payload FROM jobs')).rows, [{ payload: { v: 2 } }]);
  await db.query(`UPDATE schedules SET next_at = now() - interval '5 minutes'`);
  assert.ok((await queue.setSchedule({ ...report, cron: '0 4 * * *' })) > new Date());
});

test('crash right after the work: done twice, delivered once', options, async (t) => {
  const { db, queue } = await start(t);
  const { id } = await queue.enqueue({ handler: 'email', payload: { to: 'ann' } });
  const handlers = createHandlers(db);
  // The first worker sends the mail and dies before it can report.
  const dying = createWorker({ ...queue, done: async () => { throw new Error('killed'); }, failed: async () => {} }, handlers, { name: 'dying', concurrency: 1, leaseMs: 50 });
  await dying.claim();
  await dying.idle();
  await sleep(80);
  await queue.rescue();
  const next = createWorker(queue, handlers, { name: 'next', concurrency: 1, leaseMs: 5000 });
  await next.claim();
  await next.idle();
  assert.equal((await queue.get(id)).status, 'done');
  assert.deepEqual((await db.query('SELECT detail, tries FROM outbox')).rows, [{ detail: 'ann', tries: 2 }]);
});

test('HTTP: jobs, keys, schedules', options, async (t) => {
  const { queue } = await start(t);
  const call = await serve(t, createApp(queue));
  const job = { handler: 'email', payload: { to: 'a' }, key: 'welcome-1' };
  const first = await call('POST', '/jobs', job);
  assert.equal(first.status, 201);
  assert.deepEqual((await call('POST', '/jobs', job)).body, { id: first.body.id, created: false });
  assert.equal((await call('GET', `/jobs/${first.body.id}`)).body.status, 'queued');
  assert.equal((await call('POST', `/jobs/${first.body.id}/retry`)).status, 409);
  assert.equal((await call('GET', '/jobs/999')).status, 404);
  assert.equal((await call('POST', '/jobs', { handler: 'rm' })).status, 400);
  assert.equal((await call('POST', '/jobs', { handler: 'email', at: 'soon' })).status, 400);
  const put = (over: object) => call('PUT', '/schedules/nightly', { cron: '30 2 * * *', zone: 'Europe/Berlin', handler: 'report', ...over });
  assert.equal((await put({})).status, 200);
  assert.equal((await put({ cron: '61 * * * *' })).status, 400);
  assert.equal((await put({ zone: 'Nowhere/Land' })).status, 400);
  assert.equal((await put({ cron: '0 0 31 2 *' })).status, 400);
  assert.equal((await call('GET', '/schedules')).body.length, 1);
  assert.equal((await call('DELETE', '/schedules/nightly')).status, 204);
  assert.equal((await call('DELETE', '/schedules/nightly')).status, 404);
});
