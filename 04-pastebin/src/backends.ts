import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import pg from 'pg';
import type { Blobs, Rows } from './pastes.ts';

export async function connectRows(url: string): Promise<Rows & { close(): Promise<void> }> {
  // Like storage: a database that hangs answers with an error (503), not with a request that never ends.
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 2000, query_timeout: 5000 });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  await pool.query(`CREATE TABLE IF NOT EXISTS pastes (
    id text PRIMARY KEY,
    size integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    delete_token_hash text NOT NULL
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS pastes_expires_at ON pastes (expires_at)');
  return {
    async insert({ id, size, expiresAt, deleteTokenHash }) {
      const result = await pool.query(
        'INSERT INTO pastes (id, size, expires_at, delete_token_hash) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [id, size, expiresAt, deleteTokenHash],
      );
      return result.rowCount === 1;
    },
    async find(id) {
      const { rows } = await pool.query('SELECT id, size, expires_at AS "expiresAt", delete_token_hash AS "deleteTokenHash" FROM pastes WHERE id = $1', [id]);
      return rows[0] ?? null;
    },
    async remove(id) {
      await pool.query('DELETE FROM pastes WHERE id = $1', [id]);
    },
    async expired(now, limit) {
      const { rows } = await pool.query('SELECT id FROM pastes WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2', [now, limit]);
      return rows.map((row) => row.id);
    },
    close: () => pool.end(),
  };
}

export async function connectBlobs(endpoint: string, bucket: string, bodyTimeoutMs = 3000): Promise<Blobs> {
  const s3 = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    // Without limits the SDK retries for about 12 s before a reader sees an error.
    maxAttempts: 2,
    // throwOnRequestTimeout: otherwise a slow answer only logs a warning and the reader keeps waiting.
    requestHandler: { connectionTimeout: 500, requestTimeout: 1500, throwOnRequestTimeout: true },
    // Local trial storage without accounts; real object storage needs real credentials.
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? 'local',
      secretAccessKey: process.env.S3_SECRET_KEY ?? 'local',
    },
  });
  // Storage may still be starting, and a fresh one needs a while before the first write works.
  // Wait up to 60 s until a test object can be written, so the app only serves once storage does.
  for (let attempt = 1; ; attempt++) {
    try {
      try {
        await s3.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw error;
        await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      }
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: '.ready', Body: 'ok' }));
      break;
    } catch (error) {
      if (attempt === 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  return {
    async put(key, body) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'text/plain; charset=utf-8' }));
    },
    async get(key) {
      try {
        const reply = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        // requestTimeout only covers the wait for the headers. Storage that stops in the middle of the text would
        // hold up this reader and everybody who waits for the same paste.
        const body = reply.Body as NonNullable<typeof reply.Body> & Readable;
        const timer = setTimeout(() => body.destroy(new Error('Storage stopped sending')), bodyTimeoutMs);
        try {
          return Buffer.from(await body.transformToByteArray());
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        if (error instanceof NoSuchKey || (error as { name?: string }).name === 'NoSuchKey') return null;
        throw error;
      }
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

// A real CDN has a purge API. The nginx stand-in refetches the URL instead: the fresh 404 replaces the copy.
export function cdnPurge(cdn: string, token: string, timeoutMs = 2000) {
  return async (id: string) => {
    // Bounded, so a hanging CDN cannot keep the owner's DELETE waiting.
    const res = await fetch(`${cdn}/${id}`, { headers: { 'x-purge-token': token }, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    if (res.status !== 404) throw new Error(`CDN answered ${res.status}`);
  };
}
