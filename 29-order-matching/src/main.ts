import { openExchange } from './exchange.ts';
import { drain } from './http.ts';
import { createApp } from './server.ts';

const env = process.env;
if (!env.ADMIN_TOKEN) throw new Error('ADMIN_TOKEN is missing');
const began = performance.now();
const exchange = await openExchange(env.JOURNAL ?? 'data/journal', (error) => {
  // Nobody has got a confirmation for what was not written. After the restart the journal says what counts.
  console.error('Cannot write the journal:', error.message);
  process.exit(1);
});
console.log(`${exchange.engine.count()} commands read in ${Math.round(performance.now() - began)} ms`);
const port = Number(env.PORT ?? 3000);
const server = createApp(exchange, { adminToken: env.ADMIN_TOKEN }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Exchange on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await drain(server, 2000);
  await exchange.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
