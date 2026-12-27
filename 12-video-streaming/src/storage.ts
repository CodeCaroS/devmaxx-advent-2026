import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { Sink } from './upload.ts';

export const UPLOADS = 'uploads'; // raw files, never served
export const STREAMS = 'streams'; // finished HLS, read by the CDN

export type Storage = {
  sink(bucket: string, key: string, type: string): Sink;
  putFile(bucket: string, key: string, path: string, type: string): Promise<void>;
  /** Fails when the storage sends nothing for a while, and at once when `signal` fires. */
  getFile(bucket: string, key: string, path: string, signal?: AbortSignal): Promise<void>;
  removePrefix(bucket: string, prefix: string): Promise<void>;
  remove(bucket: string, key: string): Promise<void>;
};

export async function connectStorage(endpoint: string, stallMs = 30_000): Promise<Storage> {
  const s3 = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    maxAttempts: 2,
    // As in the pastebin, but with room for an 8 MB part or a whole segment: 1.5 s would cut those off.
    requestHandler: { connectionTimeout: 1000, requestTimeout: 30_000, throwOnRequestTimeout: true },
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? 'local', secretAccessKey: process.env.S3_SECRET_KEY ?? 'local' },
  });
  // A fresh SeaweedFS needs a few seconds before the first write works: wait until a test object can be written.
  for (let attempt = 1; ; attempt++) {
    try {
      for (const Bucket of [UPLOADS, STREAMS]) {
        try {
          await s3.send(new HeadBucketCommand({ Bucket }));
        } catch (error) {
          if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw error;
          await s3.send(new CreateBucketCommand({ Bucket }));
        }
        await s3.send(new PutObjectCommand({ Bucket, Key: '.ready', Body: 'ok' }));
      }
      break;
    } catch (error) {
      if (attempt === 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  const remove = async (Bucket: string, Key: string) => void (await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key }] } })));
  return {
    sink(Bucket, Key, ContentType) {
      let UploadId = '';
      const parts: { PartNumber: number; ETag: string }[] = [];
      return {
        put: async (Body) => void (await s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType }))),
        start: async () => void (UploadId = (await s3.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType }))).UploadId!),
        async part(PartNumber, Body) {
          const { ETag } = await s3.send(new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, Body }));
          parts.push({ PartNumber, ETag: ETag! });
        },
        complete: async () => void (await s3.send(new CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: parts } }))),
        abort: async () => void (await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))),
      };
    },
    // A segment is a few MB: read whole, so the SDK may retry the request.
    putFile: async (Bucket, Key, path, ContentType) => void (await s3.send(new PutObjectCommand({ Bucket, Key, Body: await readFile(path), ContentType }))),
    async getFile(Bucket, Key, path, signal) {
      const reply = await s3.send(new GetObjectCommand({ Bucket, Key }), { abortSignal: signal });
      // requestTimeout ends with the headers. A big file may take long, but it has to move.
      const stalled = new AbortController();
      const file = createWriteStream(path);
      let written = -1;
      const watch = setInterval(() => {
        if (file.bytesWritten === written) stalled.abort(new Error('Storage stopped sending'));
        written = file.bytesWritten;
      }, stallMs);
      try {
        await pipeline(reply.Body as NodeJS.ReadableStream, file, { signal: signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal });
      } finally {
        clearInterval(watch);
      }
    },
    async removePrefix(Bucket, Prefix) {
      for (let token: string | undefined; ; ) {
        const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken: token }));
        if (page.Contents?.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: page.Contents.map(({ Key }) => ({ Key })) } }));
        if (!page.IsTruncated) return;
        token = page.NextContinuationToken;
      }
    },
    remove,
  };
}
