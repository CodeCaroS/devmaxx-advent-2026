import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, isDay, nights } from '../src/dates.ts';

test('nights: the day of departure does not count, clock changes do not matter', () => {
  assert.equal(nights('2026-12-30', '2027-01-02'), 3);
  assert.equal(nights('2027-03-27', '2027-03-29'), 2);
  assert.equal(nights('2027-01-02', '2027-01-02'), 0);
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
});

test('only real days are days', () => {
  assert.ok(isDay('2028-02-29'));
  for (const bad of ['2027-02-29', '2026-13-01', '2026-1-1', '2026-12-31T00:00:00Z', '', null, 5]) assert.ok(!isDay(bad), String(bad));
});
