/** One object being written. Small bodies use `put`; larger ones use a multipart upload. */
export type Sink = {
  put(body: Buffer): Promise<void>;
  start(): Promise<void>;
  part(number: number, body: Buffer): Promise<void>;
  complete(): Promise<void>;
  abort(): Promise<void>;
};

export class TooLarge extends Error {}
export class Empty extends Error {}

/**
 * Copies a request body to storage in parts. Memory use is one part (plus one chunk), whatever the file size,
 * and the loop only asks the socket for more data after the previous part is stored: that is the backpressure.
 * An aborted connection, a storage error or going over the limit aborts the multipart upload, so no parts stay behind.
 */
export async function streamUpload(source: AsyncIterable<Buffer>, sink: Sink, { maxBytes, partBytes }: { maxBytes: number; partBytes: number }) {
  let size = 0;
  let chunks: Buffer[] = [];
  let buffered = 0;
  let parts = 0;
  let started = false;
  try {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maxBytes) throw new TooLarge();
      chunks.push(chunk);
      buffered += chunk.length;
      if (buffered >= partBytes) {
        if (!started) (await sink.start(), (started = true));
        await sink.part(++parts, Buffer.concat(chunks));
        chunks = [];
        buffered = 0;
      }
    }
    if (size === 0) throw new Empty();
    if (!started) await sink.put(Buffer.concat(chunks));
    else {
      if (buffered > 0) await sink.part(++parts, Buffer.concat(chunks));
      await sink.complete();
    }
    return size;
  } catch (error) {
    if (started) await sink.abort().catch(() => {});
    throw error;
  }
}
