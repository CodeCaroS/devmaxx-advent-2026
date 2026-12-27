/**
 * Turns many single questions into few big ones. While `parallel` queries are running, new questions collect
 * and go out together. So the busier it is, the cheaper a question becomes.
 */
export function createLoader<T>(fetchMany: (keys: string[]) => Promise<Map<string, T>>, { parallel = 3, max = 500 } = {}) {
  type Waiting = { resolve(value: T | null): void; reject(error: unknown): void };
  const waiting = new Map<string, Waiting[]>();
  let running = 0;
  function pump() {
    while (running < parallel && waiting.size) {
      const batch = new Map<string, Waiting[]>();
      for (const [key, callers] of waiting) {
        if (batch.size === max) break;
        batch.set(key, callers);
        waiting.delete(key);
      }
      running++;
      fetchMany([...batch.keys()])
        .then(
          (found) => batch.forEach((callers, key) => callers.forEach((c) => c.resolve(found.get(key) ?? null))),
          (error) => batch.forEach((callers) => callers.forEach((c) => c.reject(error))),
        )
        .finally(() => (running--, pump()));
    }
  }
  return (key: string) =>
    new Promise<T | null>((resolve, reject) => {
      const callers = waiting.get(key);
      if (callers) return void callers.push({ resolve, reject });
      waiting.set(key, [{ resolve, reject }]);
      setImmediate(pump); // everything that arrived in the same moment goes along
    });
}
