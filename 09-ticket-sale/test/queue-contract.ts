import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PollInput, QueueStore } from '../src/waiting-room.ts';

/** The same checks run against the in-memory fake and against real Redis, so the fake cannot drift from the script. */
export function queueContract(label: string, makeStore: () => Promise<QueueStore> | QueueStore, skip?: boolean) {
  const T0 = 1_000_000;
  const base = { ratePerSec: 10, maxActive: 6, sessionMs: 60_000, staleMs: 30_000, admit: true };
  const poll = (store: QueueStore, visitor: string, now: number, extra: Partial<PollInput> & { score?: number } = {}) =>
    store.poll({ ...base, visitor, now, joinScore: extra.score === undefined ? null : String(extra.score), ...extra });

  test(`${label}: queue order follows the score, joining twice keeps the first place`, { skip }, async () => {
    const s = await makeStore();
    await poll(s, 'a', T0, { score: 30, admit: false });
    await poll(s, 'b', T0, { score: 10, admit: false });
    await poll(s, 'c', T0, { score: 20, admit: false });
    assert.equal((await poll(s, 'b', T0, { admit: false })).rank, 0);
    assert.equal((await poll(s, 'c', T0, { admit: false })).rank, 1);
    assert.equal((await poll(s, 'a', T0, { score: 1, admit: false })).rank, 2);
    assert.equal((await poll(s, 'a', T0, { admit: false })).queued, 3);
    assert.equal((await poll(s, 'nobody', T0, { admit: false })).rank, null);
  });

  test(`${label}: admission follows the rate and keeps fractions of a slot`, { skip }, async () => {
    const s = await makeStore();
    for (let i = 0; i < 8; i++) await poll(s, `v${i}`, T0, { score: i, admit: false });
    await poll(s, 'v7', T0); // starts the clock
    // every poll comes 150 ms later: 10 per second earns 1.5 slots per step, so 6 slots after 600 ms
    for (let step = 1; step <= 4; step++) await poll(s, 'v7', T0 + step * 150);
    const states = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => poll(s, `v${i}`, T0 + 600, { admit: false })));
    assert.deepEqual(states.map((x) => x.activeUntil !== null), [true, true, true, true, true, true, false, false]);
  });

  test(`${label}: never more than maxActive, a released or expired slot is refilled`, { skip }, async () => {
    const s = await makeStore();
    for (let i = 0; i < 9; i++) await poll(s, `v${i}`, T0, { score: i, admit: false });
    await poll(s, 'v8', T0);
    await poll(s, 'v8', T0 + 5000); // 50 slots earned, room for 6
    const at = (i: number, now: number) => poll(s, `v${i}`, now, { admit: false });
    assert.equal((await Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) => at(i, T0 + 5000)))).filter((x) => x.activeUntil !== null).length, 6);
    await s.release('v0');
    await poll(s, 'v8', T0 + 6000);
    assert.notEqual((await at(6, T0 + 6000)).activeUntil, null);
    // all sessions end 60 s after admission; the next admission finds the room empty again
    for (let i = 7; i < 9; i++) await poll(s, `v${i}`, T0 + 60_000, { admit: false });
    const late = await poll(s, 'v8', T0 + 66_500);
    assert.notEqual(late.activeUntil, null);
    assert.equal(late.activeUntil, T0 + 66_500 + 60_000);
  });

  test(`${label}: someone who stopped polling is skipped`, { skip }, async () => {
    const s = await makeStore();
    await poll(s, 'ghost', T0, { score: 1, admit: false });
    for (let t = 0; t <= 40_000; t += 4000) await poll(s, 'alive', T0 + t, { score: 2, admit: false });
    await poll(s, 'alive', T0 + 40_000); // clock starts
    const r = await poll(s, 'alive', T0 + 41_000);
    assert.notEqual(r.activeUntil, null);
    assert.equal((await poll(s, 'ghost', T0 + 41_000, { admit: false })).rank, null);
  });

  test(`${label}: an outage in which nobody could poll costs nobody the place`, { skip }, async () => {
    const s = await makeStore();
    for (let i = 0; i < 5; i++) await poll(s, `v${i}`, T0, { score: i, admit: false });
    const back = T0 + 120_000;
    await poll(s, 'v4', back, { admit: false }); // the last one is the first to come back
    await poll(s, 'v4', back);
    await poll(s, 'v4', back + 200); // two slots
    const states = await Promise.all([0, 1, 2, 3, 4].map((i) => poll(s, `v${i}`, back + 300, { admit: false })));
    assert.deepEqual(states.map((x) => x.activeUntil !== null), [true, true, false, false, false]);
    assert.equal(states[2].rank, 0);
  });

  test(`${label}: before the start nobody is admitted`, { skip }, async () => {
    const s = await makeStore();
    await poll(s, 'a', T0, { score: 1, admit: false });
    const r = await poll(s, 'a', T0 + 3_600_000, { admit: false });
    assert.equal(r.activeUntil, null);
    assert.equal(r.rank, 0);
  });
}
