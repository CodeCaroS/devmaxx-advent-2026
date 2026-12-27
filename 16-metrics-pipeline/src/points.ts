import { need } from './http.ts';

export interface Point {
  host: string;
  metric: string;
  /** Unix milliseconds. */
  ts: number;
  value: number;
}

export const RAW_DAYS = 7;
const NAME = /^[\w.:-]{1,100}$/;
const DAY = 86_400_000;
const MAX_VALUE = 1e100; // far beyond anything measured, and far from where a sum over a minute would overflow in Postgres

/** Checks one agent report. Everything that gets past here must be storable, or it would block the pipeline forever. */
export function parseReport(body: Record<string, unknown>, now: number): Point[] {
  const { host, points } = body;
  need(typeof host === 'string' && NAME.test(host), 'host required');
  need(Array.isArray(points) && points.length >= 1 && points.length <= 1000, 'points must have 1 to 1000 entries');
  return points.map((p, i) => {
    need(p && typeof p === 'object', `points[${i}] must be an object`);
    const { metric, ts, value } = p as Record<string, unknown>;
    need(typeof metric === 'string' && NAME.test(metric), `points[${i}].metric invalid`);
    need(typeof value === 'number' && Math.abs(value) <= MAX_VALUE, `points[${i}].value must be a number up to ${MAX_VALUE}`);
    need(Number.isSafeInteger(ts), `points[${i}].ts must be Unix milliseconds`);
    // Older than the raw data we keep: a repeated point could no longer be recognised and would count twice.
    need((ts as number) > now - RAW_DAYS * DAY && (ts as number) < now + 600_000, `points[${i}].ts must be within the last ${RAW_DAYS} days`);
    return { host, metric, ts: ts as number, value };
  });
}

export type Source = 'raw' | 'rollup_1m' | 'rollup_1h';
export const MINUTE_DAYS = 30;

/** Reads the coarsest table that is still fine enough for the chart, so a year costs about as much as an hour. */
export function plan(from: number, to: number, maxPoints: number, now: number): { source: Source; stepMs: number } {
  const wanted = Math.max(1, Math.ceil((to - from) / maxPoints));
  const kept = (days: number) => from >= now - days * DAY;
  if (wanted >= 3_600_000 || !kept(MINUTE_DAYS)) return { source: 'rollup_1h', stepMs: Math.ceil(wanted / 3_600_000) * 3_600_000 };
  if (wanted >= 60_000 || !kept(RAW_DAYS)) return { source: 'rollup_1m', stepMs: Math.ceil(wanted / 60_000) * 60_000 };
  return { source: 'raw', stepMs: Math.max(1000, wanted) };
}
