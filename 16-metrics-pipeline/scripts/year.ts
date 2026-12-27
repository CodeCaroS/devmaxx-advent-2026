// Fills a year of hourly data and measures the chart over it.
// Usage: docker compose --profile test run --rm test node scripts/year.ts [series]
import { connect } from '../src/pg.ts';
import { createStore, SCHEMA } from '../src/store.ts';

const count = Number(process.argv[2] ?? 200);
const db = await connect(process.env.DATABASE_URL!, SCHEMA);
await db.query(`INSERT INTO series (host, metric) SELECT 'year-' || n, 'cpu' FROM generate_series(1, $1::int) n ON CONFLICT DO NOTHING`, [count]);
for (let from = 1; from <= count; from += 20) {
  await db.query(
    `INSERT INTO rollup_1h SELECT s.id, h, 3600, 3600 * 50, 0, 100 FROM series s, generate_series(date_trunc('hour', now()) - interval '365 days', now(), interval '1 hour') h
     WHERE s.host IN (SELECT 'year-' || n FROM generate_series($1::int, $1::int + 19) n) ON CONFLICT DO NOTHING`,
    [from],
  );
}
await db.query('ANALYZE rollup_1h');
const store = createStore(db);
const times: number[] = [];
let points = 0;
for (let i = 0; i < 200; i++) {
  const t = performance.now();
  points = (await store.chart(`year-${(i % count) + 1}`, 'cpu', Date.now() - 365 * 86_400_000, Date.now(), 300, Date.now())).points.length;
  times.push(performance.now() - t);
}
times.sort((a, b) => a - b);
const { rows } = await db.query('SELECT count(*) AS n FROM rollup_1h');
console.log(`${rows[0].n} hourly rows; a year in ${points} points: p50 ${times[100].toFixed(1)} ms, p99 ${times[197].toFixed(1)} ms`);
await db.close();
