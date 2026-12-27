import { drain } from './http.ts';
import { createHub } from './hub.ts';
import { openLog } from './log.ts';
import { createApp } from './server.ts';

const env = process.env;
if (!env.MOD_TOKEN) throw new Error('MOD_TOKEN is missing');
const log = await openLog(env.REDIS_URL ?? 'redis://localhost:6379');
const hub = createHub(log);
const { server, closeSockets } = createApp({ hub, log, modToken: env.MOD_TOKEN, slowModeMs: Number(env.SLOW_MODE_MS ?? 1000) });
const port = Number(env.PORT ?? 3000);
server.listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Chat on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  closeSockets();
  await drain(server, 3000);
  await hub.stop();
  log.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
