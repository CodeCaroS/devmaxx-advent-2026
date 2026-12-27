import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from './pg.ts';

export const SCHEMA = `
  -- seq counts the changes of an account. A device only remembers the last one it has seen.
  CREATE TABLE IF NOT EXISTS accounts (name text PRIMARY KEY, seq bigint NOT NULL);
  -- Per account, not for all together: "do you have this piece already?" would tell strangers what others store.
  CREATE TABLE IF NOT EXISTS chunks (account text NOT NULL, hash text NOT NULL, size int NOT NULL, PRIMARY KEY (account, hash));
  -- Every version stays, so an overwritten text can be brought back.
  CREATE TABLE IF NOT EXISTS versions (
    account text NOT NULL,
    path text NOT NULL,
    version int NOT NULL,
    seq bigint NOT NULL,
    chunks text[] NOT NULL,
    size bigint NOT NULL,
    deleted boolean NOT NULL,
    device text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account, path, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS versions_seq ON versions (account, seq);
`;

export interface FileVersion {
  path: string;
  version: number;
  seq: number;
  chunks: string[];
  size: number;
  deleted: boolean;
  device: string;
}
const toVersion = (r: any): FileVersion => ({ path: r.path, version: r.version, seq: Number(r.seq), chunks: r.chunks, size: Number(r.size), deleted: r.deleted, device: r.device });

export type Commit = { path: string; base: number; chunks: string[]; deleted: boolean; device: string };
export type CommitResult = { ok: true; version: number } | { ok: false; reason: 'conflict' } | { ok: false; reason: 'missing'; missing: string[] };

export function createStore(db: Database, blobDir: string) {
  const file = (account: string, hash: string) => join(blobDir, account, hash.slice(0, 2), hash);
  async function missing(account: string, hashes: string[]) {
    const { rows } = await db.query('SELECT h FROM unnest($2::text[]) h WHERE NOT EXISTS (SELECT 1 FROM chunks WHERE account = $1 AND hash = h)', [account, hashes]);
    return [...new Set(rows.map((r) => r.h as string))];
  }
  return {
    missing,
    async putChunk(account: string, hash: string, data: Buffer) {
      const target = file(account, hash);
      await mkdir(join(target, '..'), { recursive: true });
      const temporary = `${target}.${randomUUID()}`;
      const handle = await open(temporary, 'wx');
      try {
        await handle.writeFile(data);
        await handle.sync(); // on disk before the database says that we have it
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
      await db.query('INSERT INTO chunks VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [account, hash, data.length]);
    },
    async getChunk(account: string, hash: string) {
      const known = await db.query('SELECT 1 FROM chunks WHERE account = $1 AND hash = $2', [account, hash]);
      return known.rowCount ? readFile(file(account, hash)) : null;
    },
    /** A new version, but only on top of the one the device has seen. Otherwise somebody was faster. */
    async commit(account: string, c: Commit): Promise<CommitResult> {
      const lacking = await missing(account, c.chunks);
      if (lacking.length) return { ok: false, reason: 'missing', missing: lacking };
      return db.tx(async (query): Promise<CommitResult> => {
        // The row lock puts all commits of an account in a line. So a device that has seen seq 7 has seen everything up to 7.
        await query('INSERT INTO accounts VALUES ($1, 0) ON CONFLICT DO NOTHING', [account]);
        const seq = Number((await query('SELECT seq FROM accounts WHERE name = $1 FOR UPDATE', [account])).rows[0].seq) + 1;
        const current = (await query('SELECT version, deleted FROM versions WHERE account = $1 AND path = $2 ORDER BY version DESC LIMIT 1', [account, c.path])).rows[0];
        const expected = current?.version ?? 0;
        if (c.base !== expected && !(c.base === 0 && current.deleted)) return { ok: false, reason: 'conflict' };
        await query(
          `INSERT INTO versions (account, path, version, seq, chunks, size, deleted, device)
           VALUES ($1, $2, $3, $4, $5::text[], (SELECT coalesce(sum(size), 0) FROM unnest($5::text[]) h JOIN chunks ON account = $1 AND hash = h), $6, $7)`,
          [account, c.path, expected + 1, seq, c.chunks, c.deleted, c.device],
        );
        await query('UPDATE accounts SET seq = $2 WHERE name = $1', [account, seq]);
        return { ok: true, version: expected + 1 };
      });
    },
    /** The latest version of every file that changed after seq, oldest change first. */
    async changes(account: string, after: number, limit = 500) {
      const { rows } = await db.query(
        `SELECT * FROM versions v WHERE account = $1 AND seq > $2
         AND NOT EXISTS (SELECT 1 FROM versions n WHERE n.account = v.account AND n.path = v.path AND n.version > v.version) ORDER BY seq LIMIT $3`,
        [account, after, limit],
      );
      return rows.map(toVersion);
    },
    history: async (account: string, path: string) =>
      (await db.query('SELECT * FROM versions WHERE account = $1 AND path = $2 ORDER BY version DESC LIMIT 100', [account, path])).rows.map((r) => ({ ...toVersion(r), createdAt: r.created_at })),
    ping: async () => void (await db.query('SELECT 1')),
  };
}
export type Store = ReturnType<typeof createStore>;
