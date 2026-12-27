import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sha256 } from '../src/chunker.ts';
import { createDevice } from '../src/device.ts';
import { connect } from '../src/pg.ts';
import { createApp } from '../src/server.ts';
import { createStore, SCHEMA } from '../src/store.ts';
import { freshSchema, serve, sleep } from './helpers.ts';

// Needs Postgres: `docker compose --profile test run --rm --build test`
const options = { skip: !process.env.DATABASE_URL };

async function start(t: TestContext) {
  const db = await connect(await freshSchema(t), SCHEMA);
  const dir = await mkdtemp(join(tmpdir(), 'sync-'));
  t.after(async () => (await db.close(), await rm(dir, { recursive: true, force: true })));
  const call = await serve(t, createApp(createStore(db, join(dir, 'blobs'))));
  const device = (name: string) => {
    const root = join(dir, name);
    const open = () => createDevice({ root, server: call.base, account: 'ann', name });
    return {
      root,
      open,
      ...open(),
      async write(path: string, data: string | Buffer) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), data);
      },
      remove: (path: string) => rm(join(root, path), { force: true }),
      async files() {
        const out: Record<string, string> = {};
        for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
          if (e.isFile() && !e.name.startsWith('.sync')) out[join(e.parentPath, e.name).slice(root.length + 1)] = (await readFile(join(e.parentPath, e.name))).toString('latin1');
        }
        return out;
      },
    };
  };
  return { call, device, db };
}

test('new, changed and deleted files travel; the state survives a restart', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  await a.write('notes/one.txt', 'hello');
  await a.write('empty', '');
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.files(), { 'notes/one.txt': 'hello', empty: '' });
  await sleep(5);
  await b.write('notes/one.txt', 'hello world');
  await b.remove('empty');
  await b.sync();
  const restarted = a.open();
  await restarted.sync();
  assert.deepEqual(await a.files(), { 'notes/one.txt': 'hello world' });
  assert.equal(restarted.traffic.sent, 0);
});

test('a small change in a big file sends and fetches little', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  const data = randomBytes(20_000_000);
  await a.write('video.bin', data);
  await a.sync();
  await b.sync();
  assert.equal(a.traffic.sent, 20_000_000);
  await a.write('video.bin', Buffer.concat([data.subarray(0, 5_000_000), Buffer.from('inserted'), data.subarray(5_000_000)]));
  await a.write('copy.bin', data);
  await a.sync();
  await b.sync();
  assert.ok(a.traffic.sent - 20_000_000 < 2_100_000, `${a.traffic.sent}`);
  assert.ok(b.traffic.received - 20_000_000 < 2_100_000, `${b.traffic.received}`);
  assert.deepEqual(await b.files(), await a.files());
});

test('both change the same file offline: both texts survive, on both devices', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  await a.write('plan.txt', 'v1');
  await a.sync();
  await b.sync();
  await sleep(5);
  await a.write('plan.txt', 'from the laptop');
  await b.write('plan.txt', 'from the phone!');
  await a.sync();
  await b.sync();
  await a.sync();
  const files = await a.files();
  assert.deepEqual(await b.files(), files);
  assert.equal(files['plan.txt'], 'from the laptop');
  const [copy] = Object.keys(files).filter((f) => f.startsWith('plan (Konflikt phone'));
  assert.equal(files[copy], 'from the phone!');
});

test('a change beats a deletion, in both directions; equal changes are no conflict', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  for (const f of ['x', 'y', 'z']) await a.write(f, 'old');
  await a.sync();
  await b.sync();
  await sleep(5);
  await a.remove('x');
  await b.write('x', 'edited on b');
  await a.write('y', 'edited on a');
  await b.remove('y');
  await a.write('z', 'same');
  await b.write('z', 'same');
  for (const d of [a, b, a, b]) await d.sync();
  const expected = { x: 'edited on b', y: 'edited on a', z: 'same' };
  assert.deepEqual(await a.files(), expected);
  assert.deepEqual(await b.files(), expected);
});

test('four devices change random files for a while: all end equal and no text is lost', options, async (t) => {
  const { device, db } = await start(t);
  const devices = ['a', 'b', 'c', 'd'].map(device);
  await Promise.all(devices.map((d) => mkdir(d.root)));
  const written: string[] = [];
  await Promise.all(devices.map(async (d, i) => {
    for (let step = 0; step < 25; step++) {
      const path = `f${Math.floor(Math.random() * 4)}`;
      const text = `device ${i} step ${step} ${'.'.repeat(step)}`;
      if (Math.random() < 0.15) await d.remove(path);
      else {
        await d.write(path, text);
        written.push(text);
      }
      await d.sync();
      await sleep(Math.random() * 10);
    }
  }));
  for (let i = 0; i < 2; i++) for (const d of devices) await d.sync();
  const files = await Promise.all(devices.map((d) => d.files()));
  for (const f of files) assert.deepEqual(f, files[0]);
  // Every text that was ever saved and synced is still there: as a file, a conflict copy or an old version.
  const stored = new Set((await db.query('SELECT unnest(chunks) AS hash FROM versions')).rows.map((r) => r.hash));
  for (const text of written) assert.ok(stored.has(sha256(Buffer.from(text))), text);
});

test('a file becomes a folder and the other way round', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  await a.write('x', 'file');
  await a.write('y/deep/one', '1');
  await a.write('y/two', '2');
  await a.sync();
  await b.sync();
  await a.remove('x');
  await a.write('x/inside', 'folder');
  await rm(join(a.root, 'y'), { recursive: true });
  await a.write('y', 'file now');
  await a.sync();
  await b.sync();
  assert.deepEqual(await b.files(), { 'x/inside': 'folder', y: 'file now' });
});

test('one makes a file, the other a folder of the same name: both stay, and nothing else is held up', options, async (t) => {
  const { device } = await start(t);
  for (const [first, second] of [['laptop', 'phone'], ['phone', 'laptop']]) {
    const [a, b] = [device(first), device(second)];
    const at = `${first}-project`;
    await a.sync().catch(() => {});
    await b.sync().catch(() => {});
    if (first === 'laptop') await a.write(at, 'a file'), await b.write(`${at}/plan.txt`, 'a folder');
    else await a.write(`${at}/plan.txt`, 'a folder'), await b.write(at, 'a file');
    await a.sync();
    await a.write('other', first);
    await a.sync();
    for (const d of [b, a, b, a]) await d.sync();
    const files = await a.files();
    assert.deepEqual(await b.files(), files);
    assert.equal(files.other, first);
    const texts = Object.entries(files).filter(([path]) => path.startsWith(at)).map(([, text]) => text);
    assert.deepEqual(texts.sort(), ['a file', 'a folder']);
  }
});

test('files behind a link that leads outside are neither sent nor written', options, async (t) => {
  const { device } = await start(t);
  const [a, b] = [device('laptop'), device('phone')];
  await a.write('out/secret.txt', 'x');
  await a.sync();
  await mkdir(b.root);
  await mkdir(`${b.root}-elsewhere`);
  await symlink(`${b.root}-elsewhere`, join(b.root, 'out'), 'junction');
  await assert.rejects(b.sync(), /leads out/);
  assert.deepEqual(await readdir(`${b.root}-elsewhere`), []);
  // The rest goes on in both directions, and the file comes as soon as the link is gone.
  await a.write('later.txt', 'y');
  await b.write('mine.txt', 'z');
  await a.sync();
  await assert.rejects(b.open().sync(), /leads out/);
  await a.sync();
  assert.deepEqual([(await b.files())['later.txt'], (await a.files())['mine.txt']], ['y', 'z']);
  await rm(join(b.root, 'out'));
  await b.open().sync();
  assert.equal((await b.files())['out/secret.txt'], 'x');
});

test('HTTP: wrong hash, missing pieces, outdated base, foreign account', options, async (t) => {
  const { call } = await start(t);
  const data = Buffer.from('piece');
  const hash = sha256(data);
  const put = (name: string) => fetch(`${call.base}/ann/chunks/${name}`, { method: 'PUT', body: data }).then((r) => r.status);
  const commit = (over: object) => call('POST', '/ann/commit', { path: 'f', base: 0, chunks: [hash], device: 'd', ...over });
  assert.equal(await put('0'.repeat(64)), 400);
  const refused = await commit({});
  assert.deepEqual([refused.status, refused.body.missing], [422, [hash]]);
  assert.equal(await put(hash), 204);
  assert.equal((await commit({})).status, 201);
  assert.equal((await commit({})).status, 409);
  assert.equal((await commit({ base: 1 })).body.version, 2);
  assert.equal((await commit({ path: '../x' })).status, 400);
  assert.deepEqual((await call('POST', '/bob/missing', { hashes: [hash] })).body.missing, [hash], 'bob learns nothing about ann');
  assert.equal((await fetch(`${call.base}/bob/chunks/${hash}`)).status, 404);
  assert.equal((await call('GET', '/ann/history?path=f')).body.versions.length, 2);
});
