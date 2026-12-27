import { setTimeout as sleep } from 'node:timers/promises';
import { MAX, sha256 } from './chunker.ts';
import { createApi, HttpError, need } from './http.ts';
import { validPath } from './paths.ts';
import type { Store } from './store.ts';

const HASH = /^[0-9a-f]{64}$/;
const isHashes = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every((h) => typeof h === 'string' && HASH.test(h));

export function createApp(store: Store) {
  const at = (rest: string) => new RegExp(`^/([a-z0-9-]{1,40})/${rest}$`);
  return createApi(
    [
      ['GET', /^\/health$/, async () => (await store.ping(), { body: { ok: true } })],
      ['POST', at('missing'), async ({ params, body }) => {
        const { hashes } = await body();
        need(isHashes(hashes, 10_000), 'hashes: up to 10000 SHA-256 values');
        return { body: { missing: await store.missing(params[0], hashes) } };
      }],
      ['PUT', at('chunks/([0-9a-f]{64})'), async ({ params: [account, hash], raw }) => {
        const data = await raw(MAX);
        // Never believe the name: a wrong piece would end up in every file that contains it.
        need(sha256(data) === hash, 'Content does not match the hash');
        await store.putChunk(account, hash, data);
        return { status: 204 };
      }],
      ['GET', at('chunks/([0-9a-f]{64})'), async ({ params: [account, hash] }) => {
        const data = await store.getChunk(account, hash);
        if (!data) throw new HttpError(404, 'No such chunk');
        return { body: data, headers: { 'cache-control': 'private, max-age=31536000, immutable' } };
      }],
      ['POST', at('commit'), async ({ params, body }) => {
        const { path, base, chunks, deleted = false, device } = await body();
        need(validPath(path), 'Invalid path');
        need(Number.isSafeInteger(base) && (base as number) >= 0, 'base: version this change is based on, 0 for a new file');
        need(isHashes(chunks, 100_000) && typeof deleted === 'boolean' && (!deleted || chunks.length === 0), 'Invalid chunks');
        need(typeof device === 'string' && /^[\w-]{1,30}$/.test(device), 'device required');
        const result = await store.commit(params[0], { path, base: base as number, chunks, deleted, device });
        if (result.ok) return { status: 201, body: { version: result.version } };
        return { status: result.reason === 'conflict' ? 409 : 422, body: { error: result.reason, missing: 'missing' in result ? result.missing : undefined } };
      }],
      // With wait, the answer comes as soon as something changes, or empty after that many seconds.
      ['GET', at('changes'), async ({ params, query }) => {
        const after = Number(query.get('after') ?? 0);
        const wait = Number(query.get('wait') ?? 0);
        need(Number.isSafeInteger(after) && after >= 0 && wait >= 0 && wait <= 30, 'after must be a change number, wait 0 to 30 seconds');
        for (const end = Date.now() + wait * 1000; ; await sleep(300)) {
          const changes = await store.changes(params[0], after);
          if (changes.length || Date.now() >= end) return { body: { changes } };
        }
      }],
      ['GET', at('history'), async ({ params, query }) => {
        const path = query.get('path');
        need(validPath(path), 'path required');
        return { body: { versions: await store.history(params[0], path) } };
      }],
    ],
    8 * 1024 * 1024,
  );
}
