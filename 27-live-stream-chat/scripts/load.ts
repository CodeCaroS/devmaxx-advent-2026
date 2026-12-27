// A big stream: many viewers, a steady flow of messages, and halfway a part of the audience loses its connection.
// Usage: npm run load -- [base] [viewers] [messages per second] [seconds]
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const [base = 'http://localhost:8080', viewersArg = '3000', rateArg = '100', secondsArg = '20'] = process.argv.slice(2);
const [viewers, rate, seconds] = [viewersArg, rateArg, secondsArg].map(Number);
const room = `load-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Everybody gets the same bytes, so this measures the chat and not JSON.parse three thousand times.
const parsed = new Map<string, any>();
function parse(text: string) {
  let value = parsed.get(text);
  if (!value) {
    if (parsed.size > 200) parsed.delete(parsed.keys().next().value!);
    parsed.set(text, (value = JSON.parse(text)));
  }
  return value;
}
const delays: number[] = []; // only for messages that came live
let reconnects = 0;
let finished = false;
class Viewer {
  position = '';
  count = 0;
  hash = 0; // depends on every message and on their order
  live = 0;
  socket!: WebSocket;
  waiting = new Map<string, string>();
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  connect() {
    return new Promise<void>((resolve) => {
      const attempt = () => {
        const socket = (this.socket = new WebSocket(`${base.replace('http', 'ws')}/ws?room=${room}&user=${this.name}${this.position && `&after=${this.position}`}`, { perMessageDeflate: false }));
        let first = true;
        socket.on('error', () => {});
        socket.on('close', () => {
          if (finished) return;
          reconnects++;
          setTimeout(attempt, 100 + Math.random() * 900);
        });
        socket.on('message', (data) => {
          const message = parse(data.toString());
          if (message.stored) return this.waiting.delete(message.stored);
          if (message.refused) return setTimeout(() => this.send(message.refused), message.waitMs ?? 1000);
          this.position = message.position;
          const now = Date.now();
          for (const event of message.events) {
            this.count++;
            this.hash = (this.hash * 31 + Number(event.id.split('-')[0]) + Number(event.id.split('-')[1])) % 1_000_000_007;
            if (!first && Number(this.name) % 20 === 0) delays.push(now - Number(event.text.split(' ')[0]));
          }
          if (first) {
            first = false;
            this.waiting.forEach((_, key) => this.send(key));
            resolve();
          }
        });
      };
      attempt();
    });
  }
  say(text: string) {
    const key = randomUUID();
    this.waiting.set(key, text);
    this.send(key);
  }
  send(key: string) {
    if (this.socket.readyState === WebSocket.OPEN && this.waiting.has(key)) this.socket.send(JSON.stringify({ key, text: this.waiting.get(key) }));
  }
}

const people = Array.from({ length: viewers }, (_, i) => new Viewer(String(i)));
const started = Date.now();
for (let i = 0; i < viewers; i += 200) await Promise.all(people.slice(i, i + 200).map((p) => p.connect()));
console.log(`${viewers} viewers joined in ${((Date.now() - started) / 1000).toFixed(1)} s`);
let sent = 0;
let cut = false;
const begin = Date.now();
for (let t = 0; (t = (Date.now() - begin) / 1000) < seconds; await sleep(5)) {
  for (; sent < t * rate; sent++) people[(sent * 7) % viewers].say(`${Date.now()} message ${sent}`);
  if (!cut && t > seconds / 2) {
    cut = true;
    people.filter((_, i) => i % 5 === 0).forEach((p) => p.socket.terminate());
    console.log('Every fifth viewer lost the connection');
  }
}
for (const end = Date.now() + 20_000; people.some((p) => p.count < sent); await sleep(100)) if (Date.now() > end) break;
finished = true;
const complete = people.filter((p) => p.count === sent && p.hash === people[0].hash).length;
people.forEach((p) => p.socket.terminate());
delays.sort((a, b) => a - b);
const at = (q: number) => delays[Math.min(delays.length - 1, Math.floor(delays.length * q))];
console.log(`${sent} messages to ${viewers} viewers (${Math.round((sent * viewers) / seconds)} deliveries per second), ${reconnects} reconnects`);
console.log(`From sending to seeing: p50 ${at(0.5)} ms, p99 ${at(0.99)} ms, slowest ${at(1)} ms`);
console.log(`Viewers with every message once and in the same order: ${complete} of ${viewers}`);
if (complete !== viewers || at(0.99) > 2000) throw new Error('Goal missed');
console.log('OK');
process.exit(0);
