import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { connectDatabase } from '../src/db.ts';
import { createSuggest } from '../src/suggest.ts';
import { createBlocklist } from '../src/text.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const { DATABASE_URL } = process.env;
const DAY = 24 * 3600 * 1000;

/** Every test gets its own schema, so reruns and parallel replicas never see each other's rows. */
async function inSchema(t: { after(fn: () => Promise<void>): void }) {
  const schema = `ac_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client(DATABASE_URL);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(DATABASE_URL!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return { url: url.href, admin, schema };
}

test('with real Postgres: batch, decay on write, minimum count, paging, index', { skip: !DATABASE_URL }, async (t) => {
  const { url, admin, schema } = await inSchema(t);
  const db = connectDatabase(url, DAY); // half-life one day
  t.after(() => db.close());

  await db.addSearches(new Map([['wetter münchen', 6], ['privat', 1]]));
  await db.addSearches(new Map([['wetter münchen', 2]]));
  const { rows } = await admin.query(`SELECT term, hits::int, score FROM ${schema}.search_terms ORDER BY term`);
  assert.deepEqual(rows.map((r) => [r.term, r.hits]), [['privat', 1], ['wetter münchen', 8]]);

  // Decay in SQL: pretend the row was last written two days ago, then add one search: 8 / 4 + 1.
  await admin.query(`UPDATE ${schema}.search_terms SET scored_at = now() - interval '2 days', score = 8 WHERE term = 'wetter münchen'`);
  await db.addSearches(new Map([['wetter münchen', 1]]));
  const decayed = (await admin.query(`SELECT score FROM ${schema}.search_terms WHERE term = 'wetter münchen'`)).rows[0].score;
  assert.ok(Math.abs(decayed - 3) < 0.01, `score ${decayed}`);

  // The minimum count is applied by the database query.
  assert.deepEqual((await db.loadTerms(5, '', 10)).map((r) => r.term), ['wetter münchen']);
  assert.deepEqual((await db.loadTerms(1, 'privat', 10)).map((r) => r.term), ['wetter münchen']); // paging by term

  await db.addSearches(new Map(Array.from({ length: 25 }, (_, i) => [`kino ${String.fromCharCode(97 + i)}`, 5] as const)));
  const service = createSuggest({ db, blocklist: () => createBlocklist([]), minHits: 5, halfLifeMs: DAY, pageSize: 10 });
  await service.rebuild();
  assert.equal(service.stats().index.terms, 26);
  assert.equal(service.suggest('mun')?.suggestions.length, 0);
  assert.equal(service.suggest('wetter muen')?.suggestions[0], 'wetter münchen');
  assert.equal(service.suggest('kino')?.suggestions.length, 10);

  await admin.query(`UPDATE ${schema}.search_terms SET scored_at = now() - interval '40 days' WHERE term = 'privat'`);
  await db.prune(5);
  assert.equal((await admin.query(`SELECT 1 FROM ${schema}.search_terms WHERE term = 'privat'`)).rowCount, 0);
});

test('with real Postgres: parallel writers on overlapping terms do not deadlock or lose counts', { skip: !DATABASE_URL }, async (t) => {
  const { url, admin, schema } = await inSchema(t);
  const dbs = Array.from({ length: 6 }, () => connectDatabase(url, DAY));
  t.after(() => Promise.all(dbs.map((db) => db.close())).then(() => {}));
  const terms = Array.from({ length: 200 }, (_, i) => `term ${i}`);
  await dbs[0].addSearches(new Map(terms.map((term) => [term, 1])));
  // Each writer sends the same terms in a different order.
  await Promise.all(dbs.map((db, i) => db.addSearches(new Map((i % 2 ? [...terms].reverse() : terms).map((term) => [term, 1])))));
  const { rows } = await admin.query(`SELECT min(hits)::int AS lo, max(hits)::int AS hi, count(*)::int AS n FROM ${schema}.search_terms`);
  assert.deepEqual(rows[0], { lo: 7, hi: 7, n: 200 });
});

test('replicas starting at once all create the schema', { skip: !DATABASE_URL }, async (t) => {
  const { url } = await inSchema(t);
  const replicas = Array.from({ length: 8 }, () => connectDatabase(url, DAY));
  await Promise.all(replicas.map((db) => db.loadTerms(1, '', 1)));
  await Promise.all(replicas.map((db) => db.close()));
});

test('with an unreachable database the first call fails fast and the next one retries', { skip: false }, async () => {
  const db = connectDatabase('postgres://nobody:x@127.0.0.1:1/none', DAY);
  const started = performance.now();
  await assert.rejects(db.loadTerms(1, '', 1));
  assert.ok(performance.now() - started < 3000);
  await assert.rejects(db.loadTerms(1, '', 1)); // does not stay stuck on the first rejected promise
  await db.close();
});
