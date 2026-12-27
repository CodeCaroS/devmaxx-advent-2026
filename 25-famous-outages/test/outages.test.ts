import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeSafely, checkBackups, checkRemoval, createBudget, createReconciler, mayTakeOver, Refused, rollOut } from '../src/guards.ts';
import { matchesGreedily } from '../src/regex.ts';
import { outages } from '../src/simulations.ts';

test('seven outages, each at least 100 times smaller with its protection', () => {
  assert.equal(outages.length, 7);
  for (const outage of outages) {
    const [without, protectedBy] = [outage.run(false), outage.run(true)];
    assert.ok(without > 0, outage.id);
    if (outage.id === 'gitlab-2017') assert.ok(protectedBy <= 48, 'at most two backup intervals');
    else assert.ok(protectedBy * 100 <= without, `${outage.id}: ${without} and ${protectedBy}`);
  }
});

test('the search is right, but twice the text takes four times the steps', () => {
  const count = (text: string) => {
    let steps = 0;
    const found = matchesGreedily(text, () => steps++);
    return { found, steps };
  };
  for (const text of ['', '=', 'a=b', 'abc', 'abc=', '=abc']) assert.equal(count(text).found, /.*.*=.*/.test(text), text);
  const ratio = count('x'.repeat(2000)).steps / count('x'.repeat(1000)).steps;
  assert.ok(ratio > 3.9 && ratio < 4.1, `${ratio}`);
});

test('budget: allows the limit, not one more', () => {
  const step = createBudget(3);
  for (let i = 0; i < 3; i++) step();
  assert.throws(step, Refused);
});

test('waves: a good release reaches all, a bad one stops in the wave that shows it', () => {
  const all = Array.from({ length: 1000 }, (_, i) => i);
  const installed: number[] = [];
  assert.deepEqual(rollOut(all, [0.01, 0.1, 1], (i) => installed.push(i), () => true), { installed: 1000, stopped: false });
  assert.deepEqual(installed, all);
  assert.deepEqual(rollOut(all, [0.01, 0.1, 1], () => {}, (i) => i !== 50), { installed: 100, stopped: true });
});

test('removal: the minimum stays, and never much at once', () => {
  checkRemoval({ running: 100, remove: 5, minimum: 50, maxShare: 0.05 });
  assert.throws(() => checkRemoval({ running: 100, remove: 6, minimum: 50, maxShare: 0.05 }), Refused);
  assert.throws(() => checkRemoval({ running: 52, remove: 3, minimum: 50, maxShare: 1 }), Refused);
});

test('backups: never restored and restored long ago both raise the alarm', () => {
  assert.ok(checkBackups({ now: 100, lastGoodRestore: null, maxAgeHours: 36 }));
  assert.ok(checkBackups({ now: 100, lastGoodRestore: 60, maxAgeHours: 36 }));
  assert.equal(checkBackups({ now: 100, lastGoodRestore: 64, maxAgeHours: 36 }), null);
});

test('takeover: same region and nothing missing', () => {
  const failed = { region: 'east', written: 10 };
  assert.ok(mayTakeOver(failed, { region: 'east', written: 10 }));
  assert.ok(!mayTakeOver(failed, { region: 'east', written: 9 }));
  assert.ok(!mayTakeOver(failed, { region: 'west', written: 10 }));
});

test('change: refused by a broken check, taken back when it cuts us off, kept otherwise', () => {
  let up = true;
  const change = { check: () => true, apply: () => void (up = false), revert: () => void (up = true), reachable: () => up };
  assert.equal(changeSafely({ ...change, check: () => { throw new Error('bug'); } }), 'refused');
  assert.equal(changeSafely({ ...change, check: () => false }), 'refused');
  assert.equal(changeSafely(change), 'reverted');
  assert.ok(up);
  assert.equal(changeSafely({ ...change, apply: () => {} }), 'kept');
});

test('reconciler: exactly the ordered amount may leave', () => {
  const release = createReconciler(250);
  release(100);
  release(150);
  assert.throws(() => release(1), Refused);
});
