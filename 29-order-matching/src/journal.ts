import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { crc32 } from 'node:zlib';

const encode = (text: string) => `${crc32(text).toString(16).padStart(8, '0')} ${text}\n`;
function decode(line: string): string | null {
  const text = line.slice(9);
  return line[8] === ' ' && line.slice(0, 8) === crc32(text).toString(16).padStart(8, '0') ? text : null;
}

/** Hands every line to `take`, in order. A torn last line is cut off: nobody ever got an answer for it. */
async function replay(file: FileHandle, take: (text: string) => void) {
  let good = 0; // bytes
  let damaged = -1;
  let rest: Buffer = Buffer.alloc(0);
  const check = (line: Buffer, whole: boolean) => {
    const text = whole ? decode(line.toString('utf8')) : null;
    if (text === null) damaged = good;
    // A good line after a bad one: the disk has lost something in the middle. Going on would falsify everything after it.
    else if (damaged >= 0) throw new Error(`The journal is damaged at byte ${damaged}`);
    else {
      take(text);
      good += line.length + 1;
    }
  };
  for await (const chunk of file.createReadStream({ start: 0, autoClose: false, highWaterMark: 1024 * 1024 })) {
    const data = rest.length ? Buffer.concat([rest, chunk]) : (chunk as Buffer);
    let from = 0;
    for (let end; (end = data.indexOf(10, from)) >= 0; from = end + 1) check(data.subarray(from, end), true);
    rest = data.subarray(from);
  }
  if (rest.length) check(rest, false);
  if (damaged >= 0) await file.truncate(good);
  return good;
}

/**
 * Everything that happened, line by line, on disk before anybody hears about it. While the disk is busy, new
 * lines collect and go out together: the more there is to do, the less a single one costs.
 */
export async function openJournal(path: string, take: (text: string) => void, onFail: (error: Error) => void = (error) => { throw error; }) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'a+');
  let position: number;
  try {
    position = await replay(file, take);
    await file.sync();
    // A new file also needs its name on the disk. Windows cannot do that and does not need it.
    const folder = await open(dirname(path), 'r').catch(() => null);
    await folder?.sync().catch(() => {});
    await folder?.close();
  } catch (error) {
    await file.close();
    throw error;
  }

  let lines: string[] = [];
  let next = Promise.withResolvers<void>();
  /** The batch that is on its way to the disk. */
  let current: Promise<void> = Promise.resolve();
  let writing: Promise<void> | null = null;
  let failed: Error | null = null;
  async function work() {
    while (lines.length) {
      const [batch, done] = [lines, next];
      [lines, next] = [[], Promise.withResolvers<void>()];
      current = done.promise;
      current.catch(() => {}); // whoever waits for it hears about it
      try {
        await file.appendFile(batch.join(''));
        await file.datasync();
        done.resolve();
      } catch (error) {
        // What is on the disk now? Nobody knows. Trying again could make it worse, only a restart helps.
        failed = error as Error;
        next.promise.catch(() => {});
        done.reject(failed);
        next.reject(failed);
        onFail(failed);
        return;
      }
    }
    writing = null;
  }
  return {
    size: position,
    waiting: () => lines.length,
    /** Resolves when the line is safe. */
    append(text: string): Promise<void> {
      if (failed) return Promise.reject(failed);
      lines.push(encode(text));
      const { promise } = next;
      writing ??= Promise.resolve().then(work);
      return promise;
    },
    /** Resolves when everything so far is safe. */
    settled: () => (failed ? Promise.reject(failed) : lines.length ? next.promise : current),
    async close() {
      await writing?.catch(() => {});
      await file.close();
    },
  };
}
