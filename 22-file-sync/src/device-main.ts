// Usage: node src/device-main.ts <folder> <server> <account> <device name>
import { createDevice } from './device.ts';
import { loop } from './http.ts';

const [root, server, account, name] = process.argv.slice(2);
if (!name) throw new Error('Usage: node src/device-main.ts <folder> <server> <account> <device name>');
const device = createDevice({ root, server, account, name });
console.log(`${name} keeps ${root} in sync with ${server}/${account}`);
let shown = '';
const syncing = loop('Sync', 500, async () => {
  await device.sync(1);
  const line = `${(device.traffic.sent / 1e6).toFixed(2)} MB sent, ${(device.traffic.received / 1e6).toFixed(2)} MB received`;
  if (line !== shown) console.log((shown = line));
});
const stop = () => syncing.stop().then(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
