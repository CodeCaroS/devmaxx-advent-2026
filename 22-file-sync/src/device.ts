import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { chunkFile, sha256, type Chunk } from './chunker.ts';
import { conflictPath, validPath } from './paths.ts';
import type { FileVersion } from './store.ts';

interface Known {
  version: number;
  chunks: Chunk[];
  mtimeMs: number;
  size: number;
}
interface State {
  cursor: number;
  /** What this device and the server last agreed on. */
  files: Record<string, Known>;
  /** Changes of others that could not be applied yet. One bad file must not hold up all the others. */
  waiting: Record<string, FileVersion>;
}
/** The server cannot be reached or is in trouble: that is no fault of a single file. */
class ServerDown extends Error {}
const STATE = '.sync-state.json';

/** Keeps one folder in step with the server. */
export function createDevice({ root, server, account, name }: { root: string; server: string; account: string; name: string }) {
  const base = `${server}/${account}`;
  const state = { cursor: 0, files: Object.create(null), waiting: Object.create(null) } as State;
  const traffic = { sent: 0, received: 0 };
  let loaded = false;

  async function request(path: string, init?: RequestInit) {
    const res = await fetch(base + path, init).catch((e) => Promise.reject(new ServerDown(`${path}: ${e.cause?.message ?? e.message}`)));
    if (res.status >= 500) throw new ServerDown(`${path}: ${res.status}`);
    return res;
  }
  async function call(method: string, path: string, body?: object) {
    const text = body && JSON.stringify(body);
    const res = await request(path, { method, headers: text ? { 'content-type': 'application/json' } : {}, body: text });
    const answer = (await res.json().catch(() => ({}))) as any;
    if (res.status === 400 || res.status === 413) throw new Error(`${path}: ${res.status} ${answer.error}`);
    return { status: res.status, body: answer };
  }

  async function load() {
    if (loaded) return;
    await mkdir(root, { recursive: true });
    const text = await readFile(join(root, STATE), 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (text) {
      const saved = JSON.parse(text) as State;
      state.cursor = saved.cursor;
      Object.assign(state.files, saved.files);
      Object.assign(state.waiting, saved.waiting);
    }
    loaded = true;
  }
  async function save() {
    // Written beside and then swapped, so a crash never leaves half a state.
    const temporary = join(root, `${STATE}.new`);
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, join(root, STATE));
  }

  const look = async (path: string) => {
    const info = await lstat(join(root, path)).catch(() => null);
    return info?.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : null;
  };
  /** Time and size decide. Reading every file each time would be far too slow. */
  const same = (a: { mtimeMs: number; size: number } | null, b: { mtimeMs: number; size: number } | null | undefined) => (a && b ? a.mtimeMs === b.mtimeMs && a.size === b.size : !a && !b);

  async function* walk(folder = ''): AsyncGenerator<string> {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      // Links are left alone: they may point out of the folder or in circles.
      if (entry.isDirectory()) yield* walk(path);
      else if (entry.isFile() && validPath(path)) yield path;
    }
  }

  async function read(path: string) {
    const file = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await file.stat();
      const chunks = await chunkFile(file);
      const after = await file.stat();
      // Somebody was still writing. The next round sees the finished file.
      if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) return null;
      return { chunks, mtimeMs: after.mtimeMs, size: after.size };
    } finally {
      await file.close();
    }
  }
  async function readPiece(path: string, chunk: Chunk) {
    const file = await open(join(root, path), 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(chunk.size), 0, chunk.size, chunk.offset);
      return bytesRead === chunk.size && sha256(buffer) === chunk.hash ? buffer : null;
    } finally {
      await file.close();
    }
  }

  /** Puts the new content together: pieces we already have come from our own disk, only the rest from the server. */
  async function download(target: string, hashes: string[]) {
    const local = new Map<string, { path: string; chunk: Chunk }>();
    for (const [path, known] of Object.entries(state.files)) for (const chunk of known.chunks) local.set(chunk.hash, { path, chunk });
    const chunks: Chunk[] = [];
    let offset = 0;
    const file = await open(target, 'wx');
    try {
      for (const hash of hashes) {
        const here = local.get(hash);
        let data = here ? await readPiece(here.path, here.chunk).catch(() => null) : null;
        if (!data) {
          const res = await request(`/chunks/${hash}`);
          if (!res.ok) throw new Error(`Chunk ${hash}: ${res.status}`);
          data = Buffer.from(await res.arrayBuffer());
          if (sha256(data) !== hash) throw new Error(`Chunk ${hash} is damaged`);
          traffic.received += data.length;
        }
        await file.writeFile(data);
        chunks.push({ hash, offset, size: data.length });
        offset += data.length;
      }
      await file.sync();
      return chunks;
    } finally {
      await file.close();
    }
  }

  const moveAside = (path: string) => rename(join(root, path), join(root, conflictPath(path, name, new Date())));

  async function removeIfEmpty(folder: string): Promise<boolean> {
    for (const entry of await readdir(folder, { withFileTypes: true })) if (!entry.isDirectory() || !(await removeIfEmpty(join(folder, entry.name)))) return false;
    return rmdir(folder).then(() => true, () => false);
  }
  /** A file is to go where a folder is: empty folders do not matter, anything else gets a conflict name. */
  async function makeRoom(path: string) {
    const info = await lstat(join(root, path)).catch(() => null);
    if (!info || info.isFile()) return;
    if (info.isDirectory() && (await removeIfEmpty(join(root, path)))) return;
    await moveAside(path);
  }

  /** The folder may contain links. Nothing the server names may be written outside of root. */
  async function safeFolder(path: string) {
    // A file is where a folder has to be: it moves to a conflict name and goes up under that.
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) if (await look(parts.slice(0, i).join('/'))) await moveAside(parts.slice(0, i).join('/'));
    const folder = dirname(join(root, path));
    let existing = folder;
    while (!(await lstat(existing).catch(() => null))) existing = dirname(existing);
    const [real, top] = await Promise.all([realpath(existing), realpath(root)]);
    if (real !== top && !real.startsWith(top + sep)) throw new Error(`${path} leads out of the folder`);
    await mkdir(folder, { recursive: true });
  }

  async function applyRemote(remote: FileVersion) {
    const { path } = remote;
    if (!validPath(path)) throw new Error('The server sent an invalid path');
    const known = state.files[path];
    if (known && known.version >= remote.version) return; // our own change coming back
    const now = await look(path);
    const changedHere = !same(now, known);

    if (changedHere && now) {
      const mine = await read(path);
      if (!mine) throw new Error(`${path} is being written right now`);
      if (!remote.deleted && mine.chunks.map((c) => c.hash).join() === remote.chunks.join()) {
        state.files[path] = { version: remote.version, ...mine }; // both made the same change
        return;
      }
      // Changed here, deleted there: the change wins. It goes up as the next version.
      if (remote.deleted) {
        state.files[path] = { version: remote.version, chunks: [], mtimeMs: -1, size: -1 };
        return;
      }
    }
    if (remote.deleted) {
      if (now) await rm(join(root, path));
      delete state.files[path];
      return;
    }
    // Changed there, deleted here: the change wins, the file comes back.
    await safeFolder(path);
    const temporary = join(root, `.sync-${randomUUID()}`);
    try {
      const chunks = await download(temporary, remote.chunks);
      // The download may have taken minutes. Look again, right before the old content disappears.
      if (!same(await look(path), now)) throw new Error(`${path} was changed during the download`);
      if (changedHere && now) await moveAside(path);
      await makeRoom(path);
      const { mtimeMs, size } = await lstat(temporary); // before the swap: a later change must look like one
      await rename(temporary, join(root, path));
      state.files[path] = { version: remote.version, chunks, mtimeMs, size };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Applies a change or remembers it for the next round. Returns what went wrong. */
  async function attempt(change: FileVersion): Promise<string | null> {
    try {
      await applyRemote(change);
      delete state.waiting[change.path];
      return null;
    } catch (error) {
      if (error instanceof ServerDown) throw error;
      state.waiting[change.path] = change;
      return (error as Error).message;
    }
  }
  async function pull(wait = 0) {
    for (;;) {
      const { body } = await call('GET', `/changes?after=${state.cursor}&wait=${wait}`);
      const changes = body.changes as FileVersion[];
      if (!changes.length) return;
      for (const change of changes) {
        await attempt(change);
        state.cursor = change.seq;
        await save();
      }
      wait = 0;
    }
  }

  /** false: somebody else was faster, pull first. */
  async function push(path: string, deleted: boolean) {
    const known = state.files[path];
    const mine = deleted ? null : await read(path).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (!deleted && !mine) return true; // vanished or still being written: next round
    const chunks = mine?.chunks ?? [];
    if (known && mine && known.size !== -1 && chunks.map((c) => c.hash).join() === known.chunks.map((c) => c.hash).join()) {
      state.files[path] = { version: known.version, ...mine }; // only touched, not changed
      return true;
    }
    const missing = new Set<string>();
    const hashes = [...new Set(chunks.map((c) => c.hash))];
    for (let i = 0; i < hashes.length; i += 10_000) for (const h of (await call('POST', '/missing', { hashes: hashes.slice(i, i + 10_000) })).body.missing) missing.add(h);
    for (const chunk of chunks) {
      if (!missing.delete(chunk.hash)) continue;
      const data = await readPiece(path, chunk).catch(() => null);
      if (!data) return true; // changed again since we looked: next round
      const res = await request(`/chunks/${chunk.hash}`, { method: 'PUT', body: data });
      if (!res.ok) throw new Error(`Upload: ${res.status}`);
      traffic.sent += data.length;
    }
    const { status, body } = await call('POST', '/commit', { path, base: known?.version ?? 0, chunks: chunks.map((c) => c.hash), deleted, device: name });
    if (status === 409) return false;
    if (status !== 201) throw new Error(`Commit: ${status}`);
    if (mine) state.files[path] = { version: body.version, ...mine };
    else delete state.files[path];
    return true;
  }

  /** false: somebody else was faster with at least one file. */
  async function pushAll(problems: Map<string, string>) {
    const present = new Set<string>();
    const folders = new Set<string>();
    for await (const path of walk()) {
      present.add(path);
      for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) folders.add(path.slice(0, at));
    }
    const changed: string[] = [];
    for (const path of present) if (!same(await look(path), state.files[path])) changed.push(path);
    const gone: string[] = [];
    for (const path of Object.keys(state.files)) if (!present.has(path) && !(await look(path))) gone.push(path);
    // Deletions come last: after a renaming the others still have the old file to copy from.
    // Except where a folder has become a file or a file a folder: there the old one has to make room.
    const inTheWay = (path: string) => folders.has(path) || path.split('/').some((_, i, parts) => i > 0 && present.has(parts.slice(0, i).join('/')));
    const work = [...gone.filter(inTheWay).map((p) => [p, true] as const), ...changed.map((p) => [p, false] as const), ...gone.filter((p) => !inTheWay(p)).map((p) => [p, true] as const)];

    let agreed = true;
    for (const [path, deleted] of work) {
      if (state.waiting[path]) continue; // their version first
      try {
        agreed = (await push(path, deleted)) && agreed;
      } catch (error) {
        if (error instanceof ServerDown) throw error;
        problems.set(path, (error as Error).message);
      }
    }
    return agreed;
  }

  return {
    traffic,
    /**
     * One round: first take what others did, then send what happened here. A file that makes trouble is tried again
     * next time and named in the error, after everything else has been done.
     */
    async sync(waitSeconds = 0) {
      await load();
      try {
        for (let round = 0; round < 20; round++) {
          await pull(round ? 0 : waitSeconds);
          const problems = new Map<string, string>();
          for (const change of Object.values(state.waiting)) {
            const problem = await attempt(change);
            if (problem) problems.set(change.path, problem);
          }
          if (await pushAll(problems)) {
            if (problems.size) throw new Error([...problems].map(([path, text]) => (text.includes(path) ? text : `${path}: ${text}`)).join('; '));
            return;
          }
        }
        throw new Error('Others are changing the same files too fast, next round');
      } finally {
        await save();
      }
    },
  };
}
