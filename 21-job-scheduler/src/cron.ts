// Cron expressions with time zones: "minute hour day month weekday", numbers with * , - and /.

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  /** Every hour: such a job runs through a clock change without special care. */
  hourly: boolean;
  anyDay: boolean;
  anyWeekday: boolean;
}
const MINUTE = 60_000;

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const match = part.match(/^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/);
    if (!match) throw new Error(`Cannot read "${part}"`);
    const [, a, b, step] = match;
    const from = a === undefined ? min : Number(a);
    const to = b !== undefined ? Number(b) : a === undefined || step !== undefined ? max : from;
    if (from < min || to > max || from > to || step === '0') throw new Error(`"${part}" is outside ${min}-${max}`);
    for (let v = from; v <= to; v += Number(step ?? 1)) out.add(v);
  }
  return out;
}

export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Five fields needed: minute hour day month weekday');
  const [minute, hour, day, month, weekday] = parts;
  const hours = field(hour, 0, 23);
  return {
    minute: field(minute, 0, 59),
    hour: hours,
    day: field(day, 1, 31),
    month: field(month, 1, 12),
    weekday: new Set([...field(weekday, 0, 7)].map((d) => d % 7)), // 0 and 7 are both Sunday
    hourly: hours.size === 24,
    anyDay: day === '*',
    anyWeekday: weekday === '*',
  };
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** What the clock on the wall shows. Throws for unknown time zones. */
function wall(ms: number, zone: string) {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formats.set(zone, format);
  }
  const p = Object.fromEntries(format.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return { month: p.month, day: p.day, weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(), minutes: p.hour * 60 + p.minute };
}

/**
 * First run after a moment, or null if there is none within five years (30 February).
 * Clock changes: a time that does not exist runs right after the gap; a time that exists twice runs once.
 */
export function nextRun(cron: Cron, zone: string, afterMs: number): number | null {
  const dayFits = (w: ReturnType<typeof wall>) => {
    if (!cron.month.has(w.month)) return false;
    const [day, weekday] = [cron.day.has(w.day), cron.weekday.has(w.weekday)];
    // Old cron rule: if both are given, one of them is enough.
    return cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday;
  };
  const timeFits = (minutes: number) => cron.hour.has(Math.floor(minutes / 60)) && cron.minute.has(minutes % 60);

  let t = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE;
  for (const end = t + 5 * 366 * 1440 * MINUTE; t < end; ) {
    const now = wall(t, zone);
    // Time zones only ever change at quarter hours, so quarters are the largest safe step within a day.
    const quarter = (15 - (now.minutes % 15)) * MINUTE;
    if (!dayFits(now)) {
      const left = 1440 - now.minutes;
      t += left > 120 ? (left - 60) * MINUTE : quarter; // stop an hour early: this day may be shorter
      continue;
    }
    if (!cron.hourly) {
      const before = wall(t - MINUTE, zone);
      // In some countries the gap is at midnight; then the skipped minutes are the first ones of this day.
      const from = before.day === now.day ? before.minutes + 1 : 0;
      for (let skipped = from; skipped < now.minutes; skipped++) if (timeFits(skipped)) return t;
    }
    if (timeFits(now.minutes) && (cron.hourly || wall(t - 60 * MINUTE, zone).minutes !== now.minutes)) return t;
    t += cron.hour.has(Math.floor(now.minutes / 60)) ? MINUTE : quarter;
  }
  return null;
}
