import { connectDb } from './db.ts';
import { createApp } from './server.ts';
import { connectStorage } from './storage.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const mb = 1024 * 1024;

const db = await connectDb(process.env.DATABASE_URL ?? 'postgres://video:video@localhost:5432/video');
const storage = await connectStorage(process.env.S3_ENDPOINT ?? 'http://localhost:8333');
const server = createApp({
  db,
  storage,
  maxBytes: Number(process.env.MAX_UPLOAD_MB ?? 200) * mb,
  partBytes: 8 * mb,
  maxUploads: Number(process.env.MAX_UPLOADS ?? 4),
}).listen(port, host, () => console.log(`Video API on port ${port}`));

// docker stop: finish running uploads (up to 7 s), then cut the rest off and give them a moment to abort their
// multipart upload in storage (process.exit would skip that and leave the parts behind), then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    console.log(`${signal}: finishing open requests`);
    let cutOff = false;
    setTimeout(() => ((cutOff = true), server.closeAllConnections()), 7000).unref();
    setTimeout(() => process.exit(1), 9500).unref();
    server.close(() => setTimeout(() => db.close().then(() => process.exit(cutOff ? 1 : 0)), cutOff ? 1500 : 0));
    server.closeIdleConnections();
  });
}
