import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp } from '../src/server.ts';
import { fakes } from './fakes.ts';

test('HTTP: identity, validation, posting, feed, follow, delete', async (t) => {
  const f = fakes();
  const feed = f.make();
  const server = createApp(feed, { backlog: async () => f.jobs.size, wake: () => {} });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, user: string | null, body?: string, type = 'application/json') =>
    fetch(origin + path, { method, headers: { ...(user ? { 'x-user-id': user } : {}), 'content-type': type }, body });

  assert.equal((await call('GET', '/feed', null)).status, 400, 'no identity');
  assert.equal((await call('GET', '/feed', 'abc')).status, 400);
  assert.equal((await call('GET', '/feed', '0')).status, 400);
  assert.equal((await call('POST', '/posts', '1', '{"body":""}')).status, 400);
  assert.equal((await call('POST', '/posts', '1', JSON.stringify({ body: 'a\u0000b' }))).status, 400, 'Postgres cannot store NUL');
  assert.equal((await call('POST', '/posts', '1', '{"body":"' + 'x'.repeat(501) + '"}')).status, 400);
  assert.equal((await call('POST', '/posts', '1', 'x'.repeat(5000))).status, 400, 'body size limit');
  assert.equal((await call('POST', '/posts', '1', '{"body":"hi"}', 'text/plain')).status, 400);
  for (const query of ['limit=0', 'limit=51', 'limit=abc', 'cursor=-1', 'cursor=abc', 'source=other']) {
    assert.equal((await call('GET', `/feed?${query}`, '1')).status, 400, query);
  }

  assert.equal((await call('POST', '/follow/1', '2')).status, 204);
  assert.equal((await call('POST', '/follow/1', '2')).status, 409, 'already following');
  assert.equal((await call('POST', '/follow/2', '2')).status, 400, 'not yourself');

  const created = await call('POST', '/posts', '1', '{"body":" hello "}');
  assert.equal(created.status, 201);
  const post = await created.json();
  assert.equal(post.body, 'hello');
  await f.drain(feed);

  const page = await (await call('GET', '/feed?limit=5', '2')).json();
  assert.deepEqual(page.items.map((p: { id: number }) => p.id), [post.id]);
  assert.equal(page.nextCursor, null);
  assert.equal((await call('GET', '/feed?source=db', '2')).status, 200);

  assert.equal((await call('DELETE', `/posts/${post.id}`, '2')).status, 403);
  assert.equal((await call('DELETE', `/posts/${post.id}`, '1')).status, 204);
  assert.equal((await call('DELETE', `/posts/${post.id}`, '1')).status, 404);
  assert.deepEqual((await (await call('GET', '/feed', '2')).json()).items, []);

  assert.equal((await call('DELETE', '/follow/1', '2')).status, 204);
  assert.equal((await call('DELETE', '/follow/1', '2')).status, 409);
  assert.equal((await call('GET', '/nope', '1')).status, 404);
  assert.equal((await fetch(`${origin}/stats`)).status, 200, 'stats need no identity');
});
