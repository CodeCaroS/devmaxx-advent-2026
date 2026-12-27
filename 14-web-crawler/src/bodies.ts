import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gz = promisify(gzip);
const gun = promisify(gunzip);

export interface BodyStore {
  put(hash: string, body: Buffer): Promise<void>;
  get(hash: string): Promise<Buffer | null>;
}

/**
 * Compressed bodies as files named by their content hash: identical pages are stored once, and
 * Postgres keeps only the small, hot frontier. A file appears completely or not at all (write, then rename).
 */
export function createBodyStore(dir: string): BodyStore {
  const path = (hash: string) => join(dir, hash.slice(0, 2), `${hash}.gz`);
  return {
    async put(hash, body) {
      const file = path(hash);
      if (await stat(file).then(() => true, () => false)) return;
      await mkdir(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      // flush: on disk before it gets its name, or a power cut leaves an empty file that looks finished.
      await writeFile(temp, await gz(body, { level: 6 }), { flush: true });
      try {
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        // Windows refuses a rename onto a file another worker is just putting there. Same hash, same content: fine.
        if (!(await stat(file).then(() => true, () => false))) throw error;
      }
    },
    async get(hash) {
      return readFile(path(hash)).then((data) => gun(data), () => null);
    },
  };
}
