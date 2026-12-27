// Nights are plain calendar days of the hotel, never moments in time. So time zones cannot move them.
const DAY = 86_400_000;
export const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && addDays(v, 0) === v;
/** From the 30th to the 2nd means the nights starting on the 30th, 31st and 1st. The day of departure is free again. */
export const nights = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
