import type { Batch, Buffer } from './buffer.ts';
import type { Store } from './store.ts';

/** Buffer to database. Confirms only what is committed; a crash in between means the batch is written again, which is harmless. */
export function createWriter(buffer: Buffer, store: Pick<Store, 'write'>, consumer: string, { batch = 200, blockMs = 500, abandonedMs = 15_000 } = {}) {
  let held: Batch | null = null;
  return async function step() {
    // While the database is away the same batch is tried again and again; the rest waits in the buffer.
    held ??= await buffer.take(consumer, batch, blockMs, abandonedMs);
    if (held.ids.length) {
      await store.write(held.points);
      await buffer.done(held.ids);
    }
    held = null;
    return true;
  };
}
