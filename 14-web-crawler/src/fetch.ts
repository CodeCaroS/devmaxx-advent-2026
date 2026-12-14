import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { resolveChecked, type Guard, type Resolver } from './ssrf.ts';

export type FetchOptions = {
  userAgent: string;
  timeoutMs: number; // for the whole exchange: name lookup, connect, headers, body
  maxBytes: number; // limit for the wire bytes and, separately, for the decompressed bytes
  resolve: Resolver;
  guard: Guard;
  htmlOnly: boolean;
  etag?: string | null;
  lastModified?: string | null;
};

export type FetchResult = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer | null; // only for 2xx that passed every limit
  skipped?: 'not-html' | 'too-large' | 'encoding';
};

export class FetchError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * One GET, no redirect following: a 3xx is returned to the caller, which puts the target back into
 * the frontier. That way every hop passes robots.txt, the host queue and the address check again.
 */
export async function fetchUrl(url: string, o: FetchOptions): Promise<FetchResult> {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new FetchError('scheme', `scheme ${target.protocol} not allowed`);
  const deadline = Date.now() + o.timeoutMs;
  let lookupTimer: NodeJS.Timeout | undefined;
  const address = await Promise.race([
    resolveChecked(target.hostname, o.resolve, o.guard),
    new Promise<never>((_, reject) => (lookupTimer = setTimeout(() => reject(new FetchError('timeout', 'name lookup timed out')), o.timeoutMs))),
  ]).finally(() => clearTimeout(lookupTimer));
  const family = isIP(address);

  return new Promise<FetchResult>((resolve, reject) => {
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fn();
    };
    const headers: Record<string, string> = {
      'user-agent': o.userAgent,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      'accept-encoding': 'gzip',
      connection: 'close',
    };
    if (o.etag) headers['if-none-match'] = o.etag;
    if (o.lastModified) headers['if-modified-since'] = o.lastModified;

    const request = (target.protocol === 'https:' ? https : http).request(target, {
      method: 'GET',
      agent: false,
      headers,
      // The connection goes to the address that was just checked. A second DNS answer (rebinding) is never asked for.
      lookup: (_host, options, callback) =>
        options.all ? (callback as any)(null, [{ address, family }]) : callback(null, address, family),
    });
    const timer = setTimeout(() => request.destroy(new FetchError('timeout', `no complete answer within ${o.timeoutMs} ms`)), Math.max(1, deadline - Date.now()));
    const stop = (skipped: FetchResult['skipped'], res: http.IncomingMessage) =>
      finish(() => {
        request.destroy();
        resolve({ status: res.statusCode!, headers: res.headers, body: null, skipped });
      });

    request.on('error', (error) => finish(() => reject(error)));
    request.on('response', (res) => {
      const status = res.statusCode!;
      if (status < 200 || status >= 300) {
        // Redirects, 304 and errors: the headers are all we need.
        return finish(() => {
          request.destroy();
          resolve({ status, headers: res.headers, body: null });
        });
      }
      const type = (res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (o.htmlOnly && type !== 'text/html' && type !== 'application/xhtml+xml') return stop('not-html', res);
      if (Number(res.headers['content-length'] ?? 0) > o.maxBytes) return stop('too-large', res);

      const encoding = (res.headers['content-encoding'] ?? 'identity').toLowerCase();
      let source: Readable = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        const gunzip = createGunzip();
        res.on('error', (e) => gunzip.destroy(e));
        gunzip.on('error', (e) => finish(() => (request.destroy(), reject(e))));
        source = res.pipe(gunzip);
      } else if (encoding !== 'identity') {
        return stop('encoding', res);
      }
      let wire = 0;
      let size = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        wire += chunk.length;
        if (wire > o.maxBytes) stop('too-large', res);
      });
      // The decompressed size is counted separately: 100 KB of gzip can be 100 MB of text.
      source.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > o.maxBytes) return stop('too-large', res);
        chunks.push(chunk);
      });
      source.on('end', () => finish(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) })));
      // 'close' also follows a normal end; only an incomplete message is an error.
      res.on('close', () => res.complete || finish(() => reject(new FetchError('aborted', 'connection closed before the body was complete'))));
    });
    request.end();
  });
}
