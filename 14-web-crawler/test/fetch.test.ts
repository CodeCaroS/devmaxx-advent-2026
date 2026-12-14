import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchUrl, type FetchOptions } from '../src/fetch.ts';
import { BlockedAddressError, createGuard } from '../src/ssrf.ts';

async function setup(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => (requests.push(req), handler(req, res)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const lookups: string[] = [];
  const options: FetchOptions = {
    userAgent: 'TestBot/1.0', timeoutMs: 1000, maxBytes: 10_000, htmlOnly: true,
    guard: createGuard(['127.0.0.0/8']), // the only way to reach a local server
    resolve: async (host) => (lookups.push(host), ['127.0.0.1']),
  };
  return { port, requests, lookups, options, close: () => (server.closeAllConnections(), server.close()) };
}
const html = { 'content-type': 'text/html' };

test('connects to the checked address, sends the identity, and resolves the name once', async (t) => {
  const s = await setup((_req, res) => res.writeHead(200, html).end('<p>hi</p>'));
  t.after(s.close);
  const res = await fetchUrl(`http://pinned.example:${s.port}/a?b=1`, s.options);
  assert.equal(res.status, 200);
  assert.equal(res.body?.toString(), '<p>hi</p>');
  assert.deepEqual(s.lookups, ['pinned.example'], 'one DNS answer, used for the connection');
  assert.equal(s.requests[0].headers.host, `pinned.example:${s.port}`);
  assert.equal(s.requests[0].headers['user-agent'], 'TestBot/1.0');
});

test('a blocked address means no connection at all', async (t) => {
  const s = await setup((_req, res) => res.end('secret'));
  t.after(s.close);
  const strict = { ...s.options, guard: createGuard() };
  await assert.rejects(fetchUrl(`http://internal.example:${s.port}/`, strict), BlockedAddressError);
  await assert.rejects(fetchUrl(`http://127.0.0.1:${s.port}/`, strict), BlockedAddressError);
  await assert.rejects(fetchUrl(`http://[::1]:${s.port}/`, strict), BlockedAddressError);
  assert.equal(s.requests.length, 0);
});

test('only http and https', async () => {
  const guard = createGuard();
  await assert.rejects(fetchUrl('file:///etc/passwd', { userAgent: 'x', timeoutMs: 100, maxBytes: 1, htmlOnly: true, guard, resolve: async () => [] }), /scheme/);
});

test('redirects are returned, not followed', async (t) => {
  const s = await setup((_req, res) => res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end());
  t.after(s.close);
  const res = await fetchUrl(`http://r.example:${s.port}/`, s.options);
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, 'http://127.0.0.1:1/');
  assert.equal(s.requests.length, 1);
});

test('gzip is decoded; a gzip bomb is stopped by the decompressed limit', async (t) => {
  const bomb = gzipSync(Buffer.alloc(5_000_000));
  assert.ok(bomb.length < 10_000, 'small on the wire');
  const s = await setup((req, res) => {
    const body = req.url === '/bomb' ? bomb : gzipSync('<p>' + 'x'.repeat(5000) + '</p>');
    res.writeHead(200, { ...html, 'content-encoding': 'gzip' }).end(body);
  });
  t.after(s.close);
  const ok = await fetchUrl(`http://g.example:${s.port}/ok`, s.options);
  assert.equal(ok.body?.length, 5007);
  const stopped = await fetchUrl(`http://g.example:${s.port}/bomb`, s.options);
  assert.equal(stopped.skipped, 'too-large');
  assert.equal(stopped.body, null);
});

test('limits: declared size, streamed size, content type, encoding, broken gzip', async (t) => {
  const s = await setup((req, res) => {
    if (req.url === '/declared') return res.writeHead(200, { ...html, 'content-length': '999999' }).end('x');
    if (req.url === '/streamed') return void res.writeHead(200, html).end('x'.repeat(50_000));
    if (req.url === '/pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF');
    if (req.url === '/br') return void res.writeHead(200, { ...html, 'content-encoding': 'br' }).end('x');
    res.writeHead(200, { ...html, 'content-encoding': 'gzip' }).end('definitely not gzip');
  });
  t.after(s.close);
  const get = (path: string) => fetchUrl(`http://l.example:${s.port}${path}`, s.options);
  assert.equal((await get('/declared')).skipped, 'too-large');
  assert.equal((await get('/streamed')).skipped, 'too-large');
  assert.equal((await get('/pdf')).skipped, 'not-html');
  assert.equal((await get('/br')).skipped, 'encoding');
  await assert.rejects(get('/broken'));
  assert.equal((await fetchUrl(`http://l.example:${s.port}/pdf`, { ...s.options, htmlOnly: false })).body?.toString(), '%PDF');
});

test('a server that never answers is cut off by the timeout; a half-sent body is an error', async (t) => {
  const s = await setup((req, res) => {
    if (req.url === '/hang') return;
    res.writeHead(200, { ...html, 'content-length': '1000' });
    res.write('partial');
    setTimeout(() => res.destroy(), 50);
  });
  t.after(s.close);
  const started = Date.now();
  await assert.rejects(fetchUrl(`http://h.example:${s.port}/hang`, { ...s.options, timeoutMs: 200 }), /no complete answer/);
  assert.ok(Date.now() - started < 1000);
  await assert.rejects(fetchUrl(`http://h.example:${s.port}/half`, s.options), /closed before/);
});

test('conditional headers are sent, 304 has no body', async (t) => {
  const s = await setup((_req, res) => res.writeHead(304).end());
  t.after(s.close);
  const res = await fetchUrl(`http://c.example:${s.port}/`, { ...s.options, etag: '"abc"', lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT' });
  assert.equal(res.status, 304);
  assert.equal(s.requests[0].headers['if-none-match'], '"abc"');
  assert.equal(s.requests[0].headers['if-modified-since'], 'Wed, 01 Jan 2025 00:00:00 GMT');
});
