import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quietUntil, wallClockToInstant } from '../src/schedule.ts';

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

test('outside the window: not quiet', () => {
  assert.equal(quietUntil(at('2026-06-01T12:00:00Z'), 'Europe/Berlin', '22:00', '07:00'), null);
  assert.equal(quietUntil(at('2026-06-01T05:00:00Z'), 'Europe/Berlin', '22:00', '07:00'), null, '07:00 local is outside, the end is exclusive');
  assert.equal(quietUntil(at('2026-06-01T12:00:00Z'), 'UTC', '08:00', '08:00'), null, 'equal start and end: no quiet hours');
});

test('window over midnight, evening and after midnight end at the same morning', () => {
  // Berlin summer, UTC+2: 23:30 local on 1 June and 02:00 local on 2 June.
  assert.equal(iso(quietUntil(at('2026-06-01T21:30:00Z'), 'Europe/Berlin', '22:00', '07:00')), '2026-06-02T05:00:00.000Z');
  assert.equal(iso(quietUntil(at('2026-06-02T00:00:00Z'), 'Europe/Berlin', '22:00', '07:00')), '2026-06-02T05:00:00.000Z');
});

test('window inside one day', () => {
  assert.equal(iso(quietUntil(at('2026-06-01T11:30:00Z'), 'Europe/Berlin', '13:00', '15:00')), '2026-06-01T13:00:00.000Z');
});

test('the end of the window follows the month and year change', () => {
  assert.equal(iso(quietUntil(at('2026-12-31T23:30:00Z'), 'UTC', '22:00', '07:00')), '2027-01-01T07:00:00.000Z');
});

test('time zone with a half hour offset', () => {
  // 22:30 in Kolkata (UTC+5:30), window ends 07:00 local = 01:30 UTC.
  assert.equal(iso(quietUntil(at('2026-06-01T17:00:00Z'), 'Asia/Kolkata', '22:00', '07:00')), '2026-06-02T01:30:00.000Z');
});

test('Berlin, night of the spring DST change: the night is one hour shorter, the end is 07:00 summer time', () => {
  // 28 March 23:30 CET (UTC+1). 29 March 07:00 is CEST (UTC+2) = 05:00 UTC, not 06:00.
  assert.equal(iso(quietUntil(at('2026-03-28T22:30:00Z'), 'Europe/Berlin', '22:00', '07:00')), '2026-03-29T05:00:00.000Z');
  // 04:30 CEST, after the change, same end.
  assert.equal(iso(quietUntil(at('2026-03-29T02:30:00Z'), 'Europe/Berlin', '22:00', '07:00')), '2026-03-29T05:00:00.000Z');
});

test('Berlin, night of the autumn DST change: the end is 07:00 winter time', () => {
  // 24 October 23:30 CEST (UTC+2); 25 October 07:00 is CET (UTC+1) = 06:00 UTC.
  assert.equal(iso(quietUntil(at('2026-10-24T21:30:00Z'), 'Europe/Berlin', '22:00', '07:00')), '2026-10-25T06:00:00.000Z');
});

test('New York, both DST nights', () => {
  assert.equal(iso(quietUntil(at('2026-03-08T04:30:00Z'), 'America/New_York', '22:00', '07:00')), '2026-03-08T11:00:00.000Z'); // 23:30 EST -> 07:00 EDT
  assert.equal(iso(quietUntil(at('2026-11-01T03:30:00Z'), 'America/New_York', '22:00', '07:00')), '2026-11-01T12:00:00.000Z'); // 23:30 EDT -> 07:00 EST
});

test('window end inside the spring gap: first instant after the gap', () => {
  // New York 8 March 2026: 02:00 jumps to 03:00. Window 00:00 to 02:30, now 00:30 EST.
  assert.equal(iso(quietUntil(at('2026-03-08T05:30:00Z'), 'America/New_York', '00:00', '02:30')), '2026-03-08T07:30:00.000Z'); // 03:30 EDT
});

test('window end inside the autumn overlap: the later of the two, never earlier than needed', () => {
  // New York 1 November 2026: 01:30 happens twice. Window 00:00 to 01:30, now 00:30 EDT.
  assert.equal(iso(quietUntil(at('2026-11-01T04:30:00Z'), 'America/New_York', '00:00', '01:30')), '2026-11-01T06:30:00.000Z'); // 01:30 EST
});

test('the end is always after now', () => {
  for (const zone of ['Europe/Berlin', 'America/New_York', 'Australia/Sydney', 'Asia/Kolkata', 'Pacific/Auckland']) {
    for (let h = 0; h < 24 * 400; h += 5) {
      const now = at('2026-01-01T00:00:00Z') + h * 3600_000 + 17 * 60_000;
      const end = quietUntil(now, zone, '22:00', '07:00');
      if (end !== null) assert.ok(end > now && end - now <= 10 * 3600_000, `${zone} ${new Date(now).toISOString()}`);
    }
  }
});

test('wallClockToInstant outside any change', () => {
  assert.equal(iso(wallClockToInstant(2026, 6, 1, 7 * 60, 'Europe/Berlin')), '2026-06-01T05:00:00.000Z');
});
