export interface Wave {
  /** The moment, in milliseconds. */
  opensAt: number;
  zones: string[];
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** What a clock on the wall shows there, written as if it were UTC. */
export function wallClock(zone: string, at: number) {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    if (formats.size < 1000) formats.set(zone, format); // names come from outside, too
  }
  const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/** When the year begins in a zone. */
export function midnight(zone: string, year: number) {
  const wanted = Date.UTC(year, 0, 1);
  // Twice, in case the clocks change between the guess and the real moment.
  let at = wanted;
  for (let i = 0; i < 2; i++) at = wanted - (wallClock(zone, at) - at);
  return at;
}

/** New Year does not come once but in about 37 waves within 26 hours. Zones with the same midnight belong together. */
export function wavesOf(year: number): Wave[] {
  const waves = new Map<number, string[]>();
  for (const zone of new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])) {
    const at = midnight(zone, year);
    waves.set(at, [...(waves.get(at) ?? []), zone]);
  }
  return [...waves].map(([opensAt, zones]) => ({ opensAt, zones })).sort((a, b) => a.opensAt - b.opensAt);
}

/** The New Year people are waiting for. In the first days of January it is still the one that just began. */
export const yearFor = (now: number) => new Date(now + 360 * 86_400_000).getUTCFullYear();
