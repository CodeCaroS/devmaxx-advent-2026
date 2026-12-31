import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviews } from '../src/designs.ts';
import { explore, type Design, type Step } from '../src/explore.ts';

test('eight designs: every flaw is found, and every repaired one holds in all orders', () => {
  assert.equal(reviews.length, 8);
  for (const { title, proposals } of reviews) {
    assert.ok(proposals.some((p) => !p.good) && proposals.at(-1)!.good, title);
    for (const { name, good, design } of proposals) assert.equal(explore(design).mistake === null, good, `${title}: ${name}`);
  }
});

test('what goes wrong is what the review says', () => {
  const mistakes = reviews.map(({ proposals }) => proposals.filter((p) => !p.good).map((p) => explore(p.design).mistake!.what));
  assert.deepEqual(mistakes, [
    ['2 Personen, aber 1 gezählt'],
    ['Zwei Konten heißen „mia“'],
    Array(2).fill('Im Zwischenspeicher steht „alt“, in der Datenbank „neu“, und daran ändert sich nichts mehr'),
    ['Bestellt, aber niemand erfährt davon', 'Bestätigung ohne Bestellung'],
    ['Der Kunde hat zweimal bezahlt', 'Der Kunde hat bezahlt und bekommt nichts'],
    Array(2).fill('Worker A überschreibt das neuere Ergebnis von Worker B'),
    ['Der Auftrag ist abgehakt, aber die Punkte fehlen', '200 Punkte statt 100'],
    ['Server 1 schreibt in eine Spalte, die es nicht gibt', 'Server 2 zeigt „Mia Alt“ statt „Mia Neu“'],
  ]);
});

type Log = { log: string };
const step = (letter: string, more: Partial<Step<Log>> = {}): Step<Log> => ({ name: letter, run: (d) => void (d.log += letter), ...more });

test('really every order is tried: three times two steps give 90', () => {
  const ends = new Set<string>();
  const design: Design<Log> = {
    start: { log: '' },
    actors: ['a', 'b', 'c'].map((x) => ({ name: x, steps: [step(x), step(x.toUpperCase())] })),
    atTheEnd: (d) => (ends.add(d.log), false),
  };
  assert.equal(explore(design).mistake, null);
  assert.equal(ends.size, 90);
  assert.ok([...ends].every((e) => e.indexOf('a') < e.indexOf('A')));
});

test('a crash is tried before, between and after the steps, once per run', () => {
  const ends = (crash: 'restart' | 'gone') => {
    const found = new Set<string>();
    explore<Log>({ start: { log: '' }, actors: [{ name: 'x', crash, steps: [step('a'), step('b')] }], atTheEnd: (d) => (found.add(d.log), false) });
    return [...found].sort();
  };
  assert.deepEqual(ends('gone'), ['', 'a', 'ab']);
  assert.deepEqual(ends('restart'), ['aab', 'ab']);
});

test('the shortest story comes first; waiting for ever is a mistake; chance may stay away', () => {
  const long: Design<Log> = {
    start: { log: '' },
    actors: [{ name: 'x', steps: [step('a'), step('b'), step('c')] }, { name: 'y', steps: [step('z')] }],
    never: (d) => d.log.includes('z') && 'z',
  };
  assert.deepEqual(explore(long).mistake, { what: 'z', path: ['y: z'] });
  const waiting = { name: 'x', steps: [step('b', { when: (d: Log) => d.log === 'a' })] };
  assert.match(explore<Log>({ start: { log: '' }, actors: [waiting, { name: 'y', kind: 'chance', steps: [step('a')] }] }).mistake!.what, /wartet für immer/);
  assert.equal(explore<Log>({ start: { log: '' }, actors: [waiting, { name: 'y', steps: [step('a')] }] }).mistake, null);
  assert.equal(explore<Log>({ start: { log: '' }, actors: [{ ...waiting, kind: 'service' }] }).mistake, null);
});

test('a design that is too large says so instead of running for ever', () => {
  const steps = Array.from({ length: 6 }, (_, i) => step(String(i)));
  assert.throws(() => explore<Log>({ start: { log: '' }, actors: ['a', 'b', 'c', 'd'].map((name) => ({ name, steps })) }, 1000), /too large/);
});
