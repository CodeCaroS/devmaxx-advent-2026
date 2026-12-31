import { createGpu } from './gpu.ts';
import { drain } from './http.ts';

const port = Number(process.env.PORT ?? 4000);
const gpu = createGpu({ maxWaiting: Number(process.env.MAX_WAITING ?? 32) });
gpu.server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`GPU (simulated) on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Answers that take longer than this are continued by another GPU.
  await drain(gpu.server, 5000);
  await gpu.stop();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
