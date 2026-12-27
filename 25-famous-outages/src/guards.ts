// The seven protections. Small and general, so that they fit other systems too.

export class Refused extends Error {}

/** 1. A limit on work. A pattern that never ends costs one request, not the whole machine. */
export function createBudget(limit: number) {
  let spent = 0;
  return () => {
    if (++spent > limit) throw new Refused(`More than ${limit} steps`);
  };
}

/** 2. Release in waves, look at the result, then go on. Returns how many targets got the release. */
export function rollOut<T>(targets: T[], shares: number[], install: (target: T) => void, healthy: (target: T) => boolean) {
  let done = 0;
  for (const share of shares) {
    const wave = targets.slice(done, Math.max(done + 1, Math.ceil(targets.length * share)));
    wave.forEach(install);
    done += wave.length;
    if (!wave.every(healthy)) return { installed: done, stopped: true };
  }
  return { installed: done, stopped: false };
}

/** 3. A tool that takes things away knows how much must remain, and takes only a little at once. */
export function checkRemoval({ running, remove, minimum, maxShare }: { running: number; remove: number; minimum: number; maxShare: number }) {
  if (running - remove < minimum) throw new Refused(`${minimum} servers must remain, ${running - remove} would`);
  if (remove > running * maxShare) throw new Refused(`At most ${maxShare * 100} % at once`);
}

/** 4. A backup counts only after it was restored and looked into. Silence is an alarm too. */
export function checkBackups({ now, lastGoodRestore, maxAgeHours }: { now: number; lastGoodRestore: number | null; maxAgeHours: number }) {
  if (lastGoodRestore === null) return 'No backup was ever restored successfully';
  return now - lastGoodRestore > maxAgeHours ? `Last good restore ${now - lastGoodRestore} hours ago` : null;
}

/** 5. Who may take over? Only a copy that is close by and has everything. */
export const mayTakeOver = (failed: { region: string; written: number }, candidate: { region: string; written: number }) => candidate.region === failed.region && candidate.written === failed.written;

/** 6. A check that breaks says no. And a change that nobody can confirm afterwards undoes itself. */
export function changeSafely({ check, apply, revert, reachable }: { check: () => boolean; apply: () => void; revert: () => void; reachable: () => boolean }): 'refused' | 'reverted' | 'kept' {
  let allowed = false;
  try {
    allowed = check();
  } catch {
    // A broken check knows nothing. Nothing is not a yes.
  }
  if (!allowed) return 'refused';
  apply();
  if (reachable()) return 'kept';
  revert();
  return 'reverted';
}

/** 7. Compares what goes out with what was ordered, outside of the program that sends. */
export function createReconciler(ordered: number) {
  let sent = 0;
  return (quantity: number) => {
    if (sent + quantity > ordered) throw new Refused(`${sent} of ${ordered} sent already`);
    sent += quantity;
  };
}
