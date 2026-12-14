// Fills the table with generated terms.
// Usage: npm run seed -- [count] [seed]       (DATABASE_URL as for the app)
import pg from 'pg';
import { generateTerms } from './terms.ts';

const [count = '200000', seed = '1'] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://suggest:suggest@localhost:5432/suggest', max: 1 });
const halfLifeMs = Number(process.env.HALF_LIFE_HOURS ?? 72) * 3600 * 1000;

const terms = generateTerms(Number(count), Number(seed));
await pool.query(`SELECT pg_advisory_xact_lock(hashtext('autocomplete schema'));
  CREATE TABLE IF NOT EXISTS search_terms (
    term text COLLATE "C" PRIMARY KEY, hits bigint NOT NULL, score double precision NOT NULL, scored_at timestamptz NOT NULL)`);
await pool.query('TRUNCATE search_terms');

const started = performance.now();
const rand = (() => {
  let s = Number(seed) * 7919;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
})();
const now = Date.now();
for (let i = 0; i < terms.length; i += 10_000) {
  const batch = terms.slice(i, i + 10_000);
  // Each term was last searched 0 to 14 days ago, and its stored score is the decayed value at that time.
  const ages = batch.map(() => rand() ** 2 * 14 * 24 * 3600 * 1000);
  await pool.query(
    `INSERT INTO search_terms (term, hits, score, scored_at)
     SELECT t, h, s, to_timestamp(a / 1000.0) FROM unnest($1::text[], $2::bigint[], $3::float8[], $4::float8[]) AS b(t, h, s, a)`,
    [batch.map((b) => b.term), batch.map((b) => b.hits), batch.map((b, j) => b.hits), ages.map((age) => now - age)],
  );
}

// A few terms that surged just now: with decay they should climb above older, larger counts.
const trending = ['weihnachtsmarkt münchen', 'glühwein köln', 'winterjacke test', 'schnee wetter berlin'];
await pool.query(
  `INSERT INTO search_terms (term, hits, score, scored_at) SELECT t, 3000, 3000, now() FROM unnest($1::text[]) AS t
   ON CONFLICT (term) DO UPDATE SET hits = EXCLUDED.hits, score = EXCLUDED.score, scored_at = now()`,
  [trending],
);
const { rows } = await pool.query('SELECT count(*)::int AS n, count(*) FILTER (WHERE hits >= 5)::int AS shown FROM search_terms');
console.log(`${rows[0].n} terms written in ${((performance.now() - started) / 1000).toFixed(1)} s, ${rows[0].shown} with at least 5 searches (half-life ${halfLifeMs / 3600000} h)`);
await pool.end();
