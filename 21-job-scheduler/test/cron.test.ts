import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextRun, parseCron } from '../src/cron.ts';

/** The next runs as UTC text. */
function runs(cron: string, zone: string, after: string, count = 1) {
  const out: string[] = [];
  let t: number | null = Date.parse(after);
  while (out.length < count && (t = nextRun(parseCron(cron), zone, t)) !== null) out.push(new Date(t).toISOString().slice(0, 16));
  return out;
}

test('simple times', () => {
  assert.deepEqual(runs('0 9 * * *', 'UTC', '2026-12-21T09:00:00Z', 2), ['2026-12-22T09:00', '2026-12-23T09:00']);
  assert.deepEqual(runs('*/20 * * * *', 'UTC', '2026-12-21T09:01:30Z', 3), ['2026-12-21T09:20', '2026-12-21T09:40', '2026-12-21T10:00']);
  assert.deepEqual(runs('5,10-12 8 * * 1-5', 'UTC', '2026-12-25T08:11:00Z', 2), ['2026-12-25T08:12', '2026-12-28T08:05']);
  assert.deepEqual(runs('0 0 1 1 *', 'Asia/Kolkata', '2026-06-01T00:00:00Z'), ['2026-12-31T18:30']);
  assert.deepEqual(runs('0 0 * * 7', 'UTC', '2026-12-21T00:00:00Z'), ['2026-12-27T00:00'], '7 is Sunday');
  assert.deepEqual(runs('0 12 13 * 5', 'UTC', '2026-12-10T13:00:00Z', 3), ['2026-12-11T12:00', '2026-12-13T12:00', '2026-12-18T12:00'], 'day or weekday');
});

test('leap day and never', () => {
  assert.deepEqual(runs('0 0 29 2 *', 'Europe/Berlin', '2026-12-01T00:00:00Z'), ['2028-02-28T23:00']);
  assert.deepEqual(runs('0 0 30 2 *', 'UTC', '2026-12-01T00:00:00Z'), []);
});

test('spring in Berlin: 02:30 does not exist and runs right after the gap, the day before and after as usual', () => {
  assert.deepEqual(runs('30 2 * * *', 'Europe/Berlin', '2026-03-28T00:00:00Z', 3), ['2026-03-28T01:30', '2026-03-29T01:00', '2026-03-30T00:30']);
  assert.deepEqual(runs('0 * * * *', 'Europe/Berlin', '2026-03-29T00:00:00Z', 2), ['2026-03-29T01:00', '2026-03-29T02:00'], 'hourly jobs do not notice');
  assert.deepEqual(runs('0 9 * * *', 'Europe/Berlin', '2026-03-28T00:00:00Z', 2), ['2026-03-28T08:00', '2026-03-29T07:00'], '9:00 stays 9:00');
});

test('autumn in Berlin: 02:30 exists twice and runs once', () => {
  assert.deepEqual(runs('30 2 * * *', 'Europe/Berlin', '2026-10-24T12:00:00Z', 2), ['2026-10-25T00:30', '2026-10-26T01:30']);
  assert.deepEqual(runs('30 * * * *', 'Europe/Berlin', '2026-10-25T00:00:00Z', 3), ['2026-10-25T00:30', '2026-10-25T01:30', '2026-10-25T02:30']);
});

test('every two hours is not every hour: the changes of the clocks count', () => {
  assert.deepEqual(runs('0 */2 * * *', 'Europe/Berlin', '2026-03-28T23:30:00Z', 3), ['2026-03-29T01:00', '2026-03-29T02:00', '2026-03-29T04:00'], '2:00 is skipped and made up for at 3:00');
  assert.deepEqual(runs('0 */2 * * *', 'Europe/Berlin', '2026-10-24T23:00:00Z', 2), ['2026-10-25T00:00', '2026-10-25T03:00'], '2:00 exists twice');
  assert.deepEqual(runs('0 0-23 * * *', 'Europe/Berlin', '2026-10-24T23:30:00Z', 3), ['2026-10-25T00:00', '2026-10-25T01:00', '2026-10-25T02:00']);
});

test('midnight change of clocks (Santiago) does not lose the day', () => {
  assert.deepEqual(runs('15 0 * * *', 'America/Santiago', '2026-09-05T12:00:00Z', 2), ['2026-09-06T04:00', '2026-09-07T03:15']);
});

test('mistakes are refused', () => {
  for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '*/0 * * * *', '5-1 * * * *', 'a * * * *', '1,,2 * * * *']) assert.throws(() => parseCron(bad), undefined, bad);
  assert.throws(() => nextRun(parseCron('* * * * *'), 'Mars/Base', 0), RangeError);
});
