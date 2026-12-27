import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Db } from './db.ts';
import { UPLOADS, type Storage } from './storage.ts';
import { Empty, streamUpload, TooLarge } from './upload.ts';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const newId = () => Array.from({ length: 12 }, () => ALPHABET[randomInt(62)]).join('');
const ID = '[0-9A-Za-z]{12}';

const asset = (url: URL, type: string) => ({ body: readFileSync(url), type });
const ASSETS: Record<string, { body: Buffer; type: string }> = {
  '/assets/watch.js': asset(new URL('../public/watch.js', import.meta.url), 'text/javascript; charset=utf-8'),
  '/assets/watch.css': asset(new URL('../public/watch.css', import.meta.url), 'text/css; charset=utf-8'),
  // hls.js comes from node_modules and is served from here: no third-party host sees a viewer.
  '/assets/hls.min.js': asset(new URL('../node_modules/hls.js/dist/hls.min.js', import.meta.url), 'text/javascript; charset=utf-8'),
};
const WATCH = readFileSync(new URL('../public/watch.html', import.meta.url));

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}

export type Options = { db: Db; storage: Storage; maxBytes: number; partBytes: number; maxUploads: number; newId?: () => string };

export function createApp({ db, storage, maxBytes, partBytes, maxUploads, newId: makeId = newId }: Options) {
  let uploading = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return json(res, 400, { error: 'Bad request target' }); // for example "//": a client error, not a 503
      }
      const path = url.pathname;
      if (path === '/healthz') {
        await db.find('healthcheck');
        return json(res, 200, { ok: true });
      }
      if (path === '/api/videos' && req.method === 'POST') return await upload(req, res, url);

      const status = path.match(new RegExp(`^/api/videos/(${ID})$`));
      if (status && req.method === 'GET') {
        const video = await db.find(status[1]);
        if (!video) return json(res, 404, { error: 'No such video' });
        const base = `/stream/${video.id}/${video.readyAttempt}`;
        return json(res, 200, {
          id: video.id,
          title: video.title,
          status: video.status,
          ...(video.status === 'failed' && { reason: video.reason }),
          ...(video.status === 'ready' && {
            durationSeconds: video.durationSeconds,
            renditions: video.renditions,
            playlist: `${base}/master.m3u8`,
            poster: `${base}/poster.jpg`,
          }),
        });
      }
      if (req.method === 'GET' && new RegExp(`^/watch/${ID}$`).test(path)) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=60',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src 'self'; worker-src blob:; base-uri 'none'; form-action 'none'",
        });
        return res.end(WATCH);
      }
      const file = req.method === 'GET' ? ASSETS[path] : undefined;
      if (file) {
        res.writeHead(200, { 'content-type': file.type, 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
        return res.end(file.body);
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) json(res, 503, { error: 'Service unavailable' });
      else res.destroy();
    }
  });
  // A 200 MB upload on a slow line takes longer than Node's default 5 minutes.
  server.requestTimeout = 15 * 60 * 1000;

  async function upload(req: IncomingMessage, res: ServerResponse, url: URL) {
    const reject = (status: number, error: string, extra: Record<string, string> = {}) => {
      json(res, status, { error }, { connection: 'close', ...extra });
      // Let the client read the answer while it is still sending, then cut the connection: a refused body is not read to the end.
      req.resume();
      setTimeout(() => req.socket.destroy(), 2000).unref();
    };
    if (Number(req.headers['content-length'] ?? 0) > maxBytes) return reject(413, `Upload is larger than ${maxBytes} bytes`);
    // Each running upload holds one part in memory; beyond the limit the client waits and retries.
    if (uploading >= maxUploads) return reject(503, 'Too many uploads right now', { 'retry-after': '5' });
    // Control characters have no place in a title that ends up in a page.
    const title = (url.searchParams.get('title') ?? '').replace(/\p{C}/gu, '').trim().slice(0, 100) || 'Untitled';
    const id = makeId();
    uploading++;
    // iterator() without destroyOnReturn: on an error the socket stays open, so the answer can still be sent.
    try {
      const size = await streamUpload(req.iterator({ destroyOnReturn: false }), storage.sink(UPLOADS, id, 'application/octet-stream'), { maxBytes, partBytes });
      try {
        await db.create(id, title, size);
      } catch (error) {
        // The answer of the database can get lost after it stored the video. Ask before throwing the upload away,
        // and keep it if there is no answer again: an unused file is cheaper than a video without its source.
        const video = await db.find(id).catch(() => undefined);
        if (video === null) await storage.remove(UPLOADS, id).catch(() => {});
        if (!video) throw error;
      }
      json(res, 202, { id, status: 'processing', statusUrl: `/api/videos/${id}`, watchUrl: `/watch/${id}` });
    } catch (error) {
      if (error instanceof TooLarge) return reject(413, `Upload is larger than ${maxBytes} bytes`);
      if (error instanceof Empty) return json(res, 400, { error: 'The upload is empty' });
      if (req.socket.destroyed) return; // the client left; nobody to answer
      json(res, 503, { error: 'Upload failed, please try again' }, { connection: 'close' });
      console.error(error);
      req.resume();
      setTimeout(() => req.socket.destroy(), 2000).unref();
    } finally {
      uploading--;
    }
  }
  return server;
}

