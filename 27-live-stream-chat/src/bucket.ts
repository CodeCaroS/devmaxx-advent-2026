/** A few messages in a row are fine, then one per refillMs. Returns 0 or how long to wait. */
export function createBucket(refillMs: number, burst = 3, now = Date.now) {
  let full = 0; // the moment at which the bucket is completely refilled
  return () => {
    const wait = Math.max(full, now()) - now() - (burst - 1) * refillMs;
    if (wait > 0) return wait;
    full = Math.max(full, now()) + refillMs;
    return 0;
  };
}
