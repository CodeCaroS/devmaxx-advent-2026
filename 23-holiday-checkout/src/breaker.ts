/**
 * Stops asking a provider that hardly answers. After openMs a single trial call decides whether it goes on.
 * Counts the last `window` calls and opens at half of them failed.
 */
export function createBreaker({ window = 20, openMs = 3000, now = Date.now } = {}) {
  let recent: boolean[] = [];
  let openUntil = 0; // 0: closed
  let trial = false;
  return {
    /** How many calls may start right now, at most `free`. */
    permits(free: number) {
      if (!openUntil) return free;
      return !trial && now() >= openUntil ? Math.min(free, 1) : 0;
    },
    /** Must follow permits() when calls really start. */
    started() {
      if (openUntil) trial = true;
    },
    record(ok: boolean) {
      if (openUntil) {
        // Late answers of calls from before the opening count too: any success proves that the provider is alive.
        trial = false;
        if (ok) {
          openUntil = 0;
          recent = [];
        } else openUntil = now() + openMs;
        return;
      }
      recent.push(ok);
      if (recent.length > window) recent.shift();
      if (recent.length === window && recent.filter((r) => !r).length * 2 >= window) openUntil = now() + openMs;
    },
    get open() {
      return openUntil > 0;
    },
  };
}
