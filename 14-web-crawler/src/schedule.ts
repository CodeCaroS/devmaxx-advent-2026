/** Retry-After as seconds or HTTP date, in milliseconds; null if it cannot be read. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

/** Wait time after the n-th failure in a row: base, 2x, 4x ... up to the cap. */
export function backoffMs(failures: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, failures - 1));
}

/**
 * Recrawl interval: a changed page is visited twice as often, an unchanged one half as often,
 * within [min, max]. The first visit uses the initial value.
 */
export function nextInterval(previousS: number | null, changed: boolean, o: { initialS: number; minS: number; maxS: number }): number {
  if (previousS === null) return Math.min(o.maxS, Math.max(o.minS, o.initialS));
  return Math.min(o.maxS, Math.max(o.minS, changed ? Math.floor(previousS / 2) : previousS * 2));
}
