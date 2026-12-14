// Healthcheck for the fake DNS: one A query for hub.web.test must be answered.
import dgram from 'node:dgram';

const socket = dgram.createSocket('udp4');
socket.on('message', () => process.exit(0));
socket.send(Buffer.from('abcd01000001000000000000036875620377656204746573740000010001', 'hex'), 53, '127.0.0.1');
setTimeout(() => process.exit(1), 1000);
