// A tiny DNS server for the demo network: every name under the fake domain points to the fake web,
// three names point to addresses the crawler must refuse, every other name does not exist.
// So even a crawler that was misconfigured could not find the real internet through this resolver.
import dgram from 'node:dgram';

export function answer(query: Buffer, ip: string, domain = 'web.test'): Buffer | null {
  if (query.length < 17) return null;
  let pos = 12;
  const labels: string[] = [];
  while (query[pos] !== 0) {
    if (query[pos] > 63 || pos + query[pos] + 1 >= query.length) return null;
    labels.push(query.toString('ascii', pos + 1, pos + 1 + query[pos]).toLowerCase());
    pos += query[pos] + 1;
  }
  const name = labels.join('.');
  const end = pos + 5; // zero byte, type, class
  if (end > query.length) return null;
  const type = query.readUInt16BE(pos + 1);
  const special: Record<string, string> = { [`loopback.${domain}`]: '127.0.0.1', [`private.${domain}`]: '10.0.0.5', [`metadata.${domain}`]: '169.254.169.254' };
  const target = name.endsWith(`.${domain}`) ? (special[name] ?? ip) : null;
  const withAnswer = target !== null && type === 1;
  const head = Buffer.from(query.subarray(0, end));
  head.writeUInt16BE(0x8180 | (target === null ? 3 : 0), 2); // response, recursion available, NXDOMAIN for foreign names
  head.writeUInt16BE(withAnswer ? 1 : 0, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(0, 10);
  if (!withAnswer) return head;
  const rr = Buffer.alloc(16);
  rr.writeUInt16BE(0xc00c, 0); // pointer to the name in the question
  rr.writeUInt16BE(1, 2);
  rr.writeUInt16BE(1, 4);
  rr.writeUInt32BE(5, 6);
  rr.writeUInt16BE(4, 10);
  Buffer.from(target.split('.').map(Number)).copy(rr, 12);
  return Buffer.concat([head, rr]);
}

export function startDns(ip: string, port = 53, host = '0.0.0.0') {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    const reply = answer(msg, ip);
    if (reply) socket.send(reply, rinfo.port, rinfo.address);
  });
  socket.bind(port, host);
  return socket;
}
