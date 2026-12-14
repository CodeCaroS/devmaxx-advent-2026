import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBodyStore } from '../src/bodies.ts';
import { answer } from '../fake-web/dns.ts';
import { createFakeWeb } from '../fake-web/web.ts';

test('bodies: stored compressed under the content hash, once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bodies-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createBodyStore(dir);
  const body = Buffer.from('<p>hello</p>'.repeat(1000));
  await Promise.all([store.put('abcdef', body), store.put('abcdef', body)]); // two workers, same page
  assert.deepEqual(await store.get('abcdef'), body);
  assert.equal(await store.get('000000'), null);
});

// fetch() would not send a Host header of our choice.
function get(port: number, host: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent: false, headers: { host: `${host}.web.test`, 'accept-encoding': 'identity', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c) => (text += c)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    }).on('error', reject);
  });
}

function query(name: string, type: number) {
  const labels = name.split('.').flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x1234, 0);
  head.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(5);
  tail.writeUInt16BE(type, 1);
  tail.writeUInt16BE(1, 3);
  return Buffer.concat([head, ...labels, tail]);
}

test('fake DNS: names of the fake domain resolve, the three bad names point to bad addresses, the rest does not exist', () => {
  const ip = (reply: Buffer | null) => (reply && reply.readUInt16BE(6) === 1 ? [...reply.subarray(reply.length - 4)].join('.') : null);
  assert.equal(ip(answer(query('h001.web.test', 1), '10.99.0.10')), '10.99.0.10');
  assert.equal(ip(answer(query('loopback.web.test', 1), '10.99.0.10')), '127.0.0.1');
  assert.equal(ip(answer(query('metadata.web.test', 1), '10.99.0.10')), '169.254.169.254');
  const foreign = answer(query('example.com', 1), '10.99.0.10')!;
  assert.equal(foreign.readUInt16BE(2) & 0xf, 3, 'NXDOMAIN');
  assert.equal(foreign.readUInt16BE(6), 0);
  assert.equal(answer(query('h001.web.test', 28), '10.99.0.10')!.readUInt16BE(6), 0, 'no AAAA record');
  assert.equal(answer(Buffer.from('garbage'), 'x'), null);
});

test('fake web judges the crawler: concurrency and delay violations are counted, polite requests are not', async (t) => {
  const web = createFakeWeb({ hosts: 10, minDelayMs: 80, pages: 5 });
  web.server.listen(0, '127.0.0.1');
  await once(web.server, 'listening');
  t.after(() => (web.server.closeAllConnections(), web.server.close()));
  const port = (web.server.address() as AddressInfo).port;
  const call = (host: string, path: string, headers?: Record<string, string>) => get(port, host, path, headers);

  await call('h001', '/p/1');
  await sleep(120);
  await call('h001', '/p/2'); // polite: 80 ms were required
  assert.equal(web.report().violations.delay + web.report().violations.concurrency, 0);

  await call('h001', '/p/3'); // right after the previous one
  assert.equal(web.report().violations.delay, 1);
  await Promise.all([call('h002', '/p/1'), call('h002', '/p/2')]);
  assert.equal(web.report().violations.concurrency, 1);

  await call('h003', '/private/x'); // forbidden by its robots.txt
  assert.equal(web.report().violations.robots, 1);
  assert.equal(web.report().hostsSeen, 3);
});

test('fake web: duplicate pages are byte-identical, validators give 304, robots has a group for another bot', async (t) => {
  const web = createFakeWeb({ hosts: 10, minDelayMs: 0, pages: 5 });
  web.server.listen(0, '127.0.0.1');
  await once(web.server, 'listening');
  t.after(() => (web.server.closeAllConnections(), web.server.close()));
  const port = (web.server.address() as AddressInfo).port;
  const call = (host: string, path: string, headers?: Record<string, string>) => get(port, host, path, headers);
  assert.equal((await call('h001', '/p/3')).text, (await call('h001', '/dup/3')).text);
  const etag = (await call('h001', '/p/3')).headers.etag!;
  assert.equal((await call('h001', '/p/3', { 'if-none-match': etag })).status, 304);
  assert.match((await call('h001', '/robots.txt')).text, /User-agent: otherbot/);
  assert.equal((await call('h003', '/p/1')).status, 503);
  assert.equal((await call('unknown', '/')).status, 404);
});
