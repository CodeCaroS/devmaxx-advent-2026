// Quiet hours in the user's own time zone. Only Intl is used, so the tz database of the runtime
// decides about DST; there is no hand-written offset table.

const DAY = 24 * 3600 * 1000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function parts(ms: number, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  const p: Record<string, number> = {};
  for (const { type, value } of f.formatToParts(ms)) p[type] = Number(value);
  return p;
}

/** Offset of the zone from UTC at an instant, in ms (Berlin in summer: +2 h). */
function offsetAt(ms: number, timeZone: string): number {
  const p = parts(ms, timeZone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which the wall clock of the zone shows the given date and minute of day.
 * Spring forward: the time does not exist, the first instant after the gap is returned.
 * Fall back: the time exists twice, the later one is returned (quiet hours rather end too late than too early).
 */
export function wallClockToInstant(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, 0, minuteOfDay);
  const before = offsetAt(wall - DAY, timeZone);
  const after = offsetAt(wall + DAY, timeZone);
  const valid = [before, after].map((o) => wall - o).filter((t) => wall - offsetAt(t, timeZone) === t);
  if (valid.length > 0) return Math.max(...valid);
  // In the gap: the clocks change somewhere between these two instants. Halve the distance until it is found.
  let [lo, hi] = [wall - after, wall - before];
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid, timeZone) === before) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function parseClock(value: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** null if now is outside the quiet window, otherwise the instant the window ends. start > end means over midnight. */
export function quietUntil(now: number, timeZone: string, start: string, end: string): number | null {
  const s = parseClock(start);
  const e = parseClock(end);
  if (s === null || e === null || s === e) return null;
  const p = parts(now, timeZone);
  const minute = p.hour * 60 + p.minute;
  const inside = s < e ? minute >= s && minute < e : minute >= s || minute < e;
  if (!inside) return null;
  // Evening part of a window over midnight: it ends tomorrow. Date.UTC rolls month and year over.
  const endDay = new Date(Date.UTC(p.year, p.month - 1, p.day + (s > e && minute >= s ? 1 : 0)));
  return wallClockToInstant(endDay.getUTCFullYear(), endDay.getUTCMonth() + 1, endDay.getUTCDate(), e, timeZone);
}
