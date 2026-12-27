import type { Database } from './pg.ts';
import { MINUTE_DAYS, plan, RAW_DAYS, type Point } from './points.ts';

const DAY = 86_400_000;
const ROLLUP = `(
    series_id int NOT NULL,
    ts timestamptz NOT NULL,
    count bigint NOT NULL,
    sum double precision NOT NULL,
    min double precision NOT NULL,
    max double precision NOT NULL,
    PRIMARY KEY (series_id, ts)
  )`;
export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS series (
    id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    host text NOT NULL,
    metric text NOT NULL,
    UNIQUE (host, metric)
  );
  -- One partition per day: old data goes away by dropping a table, not by deleting millions of rows.
  CREATE TABLE IF NOT EXISTS raw (
    series_id int NOT NULL,
    ts timestamptz NOT NULL,
    value double precision NOT NULL,
    PRIMARY KEY (series_id, ts)
  ) PARTITION BY RANGE (ts);
  CREATE TABLE IF NOT EXISTS rollup_1m ${ROLLUP};
  CREATE TABLE IF NOT EXISTS rollup_1h ${ROLLUP};
`;

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const partition = (day: string) => `raw_${day.replaceAll('-', '')}`;

export function createStore(db: Database) {
  const known = new Map<string, number>();
  const partitions = new Set<string>();
  const seriesKey = (p: { host: string; metric: string }) => `${p.host}\n${p.metric}`;

  async function seriesIds(points: Point[]) {
    const missing = [...new Map(points.filter((p) => !known.has(seriesKey(p))).map((p) => [seriesKey(p), p])).values()];
    if (missing.length) {
      const names = [missing.map((p) => p.host), missing.map((p) => p.metric)];
      await db.query('INSERT INTO series (host, metric) SELECT * FROM unnest($1::text[], $2::text[]) ORDER BY 1, 2 ON CONFLICT DO NOTHING', names);
      const { rows } = await db.query('SELECT id, host, metric FROM series WHERE (host, metric) IN (SELECT * FROM unnest($1::text[], $2::text[]))', names);
      for (const r of rows) known.set(seriesKey(r), r.id);
    }
    return points.map((p) => known.get(seriesKey(p))!);
  }

  async function ensurePartitions(points: Point[]) {
    for (const day of new Set(points.map((p) => dayOf(p.ts)))) {
      if (partitions.has(day)) continue;
      const next = dayOf(Date.parse(day) + DAY);
      await db.tx(async (query) => {
        await query(`SELECT pg_advisory_xact_lock(hashtext('partitions'))`);
        await query(`CREATE TABLE IF NOT EXISTS ${partition(day)} PARTITION OF raw FOR VALUES FROM ('${day}Z') TO ('${next}Z')`);
      });
      partitions.add(day);
    }
  }

  return {
    /**
     * Stores a batch in one statement. A batch may arrive twice (a writer died before it could confirm):
     * raw skips known points, and the rollups only add what raw really took. So nothing is counted twice.
     */
    async write(points: Point[]) {
      if (!points.length) return 0;
      const ids = await seriesIds(points);
      await ensurePartitions(points);
      const rollup = (table: string, unit: string) => `${table} AS (
        INSERT INTO ${table} SELECT series_id, date_trunc('${unit}', ts, 'UTC'), count(*), sum(value), min(value), max(value) FROM added GROUP BY 1, 2 ORDER BY 1, 2
        ON CONFLICT (series_id, ts) DO UPDATE SET count = ${table}.count + EXCLUDED.count, sum = ${table}.sum + EXCLUDED.sum,
          min = least(${table}.min, EXCLUDED.min), max = greatest(${table}.max, EXCLUDED.max))`;
      // Sorted, so two writers with overlapping batches lock rows in the same order and cannot deadlock.
      const { rows } = await db.query(
        `WITH added AS (
           INSERT INTO raw SELECT s, to_timestamp(t / 1000.0), v FROM unnest($1::int[], $2::double precision[], $3::double precision[]) AS x(s, t, v) ORDER BY 1, 2
           ON CONFLICT DO NOTHING RETURNING *),
         ${rollup('rollup_1m', 'minute')}, ${rollup('rollup_1h', 'hour')}
         SELECT count(*)::int AS added FROM added`,
        [ids, points.map((p) => p.ts), points.map((p) => p.value)],
      );
      return rows[0].added as number;
    },

    async chart(host: string, metric: string, from: number, to: number, maxPoints: number, now: number) {
      const { source, stepMs } = plan(from, to, maxPoints, now);
      const columns = source === 'raw' ? 'count(*) AS count, avg(value) AS avg, min(value) AS min, max(value) AS max' : 'sum(count) AS count, sum(sum) / sum(count) AS avg, min(min) AS min, max(max) AS max';
      const { rows } = await db.query(
        `SELECT extract(epoch FROM date_bin($5 * interval '1 millisecond', ts, 'epoch')) * 1000 AS ts, ${columns} FROM ${source}
         WHERE series_id = (SELECT id FROM series WHERE host = $1 AND metric = $2) AND ts >= to_timestamp($3 / 1000.0) AND ts < to_timestamp($4 / 1000.0)
         GROUP BY 1 ORDER BY 1`,
        [host, metric, from, to, stepMs],
      );
      return { source, stepMs, points: rows.map((r) => ({ ts: Number(r.ts), count: Number(r.count), avg: r.avg as number, min: r.min as number, max: r.max as number })) };
    },

    /** Old raw days go away as whole tables. The hour table stays: a year of one series is 8,760 rows. */
    async retain(now: number) {
      const oldest = partition(dayOf(now - (RAW_DAYS + 1) * DAY));
      const { rows } = await db.query(`SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = 'raw'::regclass`);
      const old = rows.map((r) => r.name as string).filter((name) => name.split('.').pop()! < oldest);
      for (const name of old) await db.query(`DROP TABLE IF EXISTS ${name}`);
      partitions.clear();
      await db.query(`DELETE FROM rollup_1m WHERE ts < to_timestamp($1 / 1000.0)`, [now - MINUTE_DAYS * DAY]);
      return old.length;
    },

    async counts() {
      const { rows } = await db.query(`SELECT (SELECT count(*) FROM raw) AS raw, (SELECT coalesce(sum(count), 0) FROM rollup_1m) AS minutes, (SELECT coalesce(sum(count), 0) FROM rollup_1h) AS hours`);
      return { raw: Number(rows[0].raw), minutes: Number(rows[0].minutes), hours: Number(rows[0].hours) };
    },
    ping: async () => void (await db.query('SELECT 1')),
  };
}
export type Store = ReturnType<typeof createStore>;
