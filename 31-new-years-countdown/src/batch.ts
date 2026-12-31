/**
 * Collects single wishes and hands them over in bundles, one bundle at a time. While one is being written the
 * next one fills up, so a rush makes the bundles larger and not the queue longer.
 */
export function createBatcher<T, R>(writeMany: (items: T[]) => Promise<R[]>, { max = 500, waitMs = 0, limit = 20_000 } = {}) {
  type Waiting = { item: T; resolve(value: R): void; reject(error: unknown): void };
  let waiting: Waiting[] = [];
  let busy = false;
  async function pump() {
    if (busy) return;
    busy = true;
    while (waiting.length) {
      await new Promise((resolve) => (waitMs ? setTimeout(resolve, waitMs) : setImmediate(resolve)));
      const batch = waiting.slice(0, max);
      waiting = waiting.slice(max);
      try {
        const results = await writeMany(batch.map((w) => w.item));
        batch.forEach((w, i) => w.resolve(results[i]));
      } catch (error) {
        for (const w of batch) w.reject(error);
      }
    }
    busy = false;
  }
  return (item: T) =>
    new Promise<R>((resolve, reject) => {
      // Better a clear no than an answer nobody waits for any more.
      if (waiting.length >= limit) return reject(new Error('Too many waiting'));
      waiting.push({ item, resolve, reject });
      void pump();
    });
}
