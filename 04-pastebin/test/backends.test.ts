import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { test } from 'node:test';
import { cdnPurge, connectBlobs, connectRows } from '../src/backends.ts';

// Accepts connections and never answers: a database or CDN that hangs.
async function silentServer(t: { after(fn: () => void): void }) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => void sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

test('a database that hangs fails within seconds instead of never', async (t) => {
  const port = await silentServer(t);
  const started = Date.now();
  await assert.rejects(connectRows(`postgres://paste:paste@127.0.0.1:${port}/paste`), /timeout/i);
  assert.ok(Date.now() - started < 4000);
});

test('a CDN that hangs does not hold up the purge', async (t) => {
  const port = await silentServer(t);
  const started = Date.now();
  await assert.rejects(cdnPurge(`http://127.0.0.1:${port}`, 'token', 200)('AAAAAAAAAAAA'), /timeout|aborted/i);
  assert.ok(Date.now() - started < 1000);
});

test('storage that stops in the middle of a text ends the read with an error', async (t) => {
  const server = createHttpServer((req, res) => {
    if (req.method !== 'GET') return void req.resume().on('end', () => res.writeHead(200).end());
    res.writeHead(200, { 'content-length': 1000 });
    res.write('only the beginning');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const blobs = await connectBlobs(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'pastes', 200);
  const started = Date.now();
  await assert.rejects(blobs.get('AAAAAAAAAAAA'), /stopped sending|aborted/);
  assert.ok(Date.now() - started < 1500);
});
