// A meeting: many people type into one document at once. Measures how long a keystroke takes to reach everybody.
// Usage: npm run load -- [base] [people] [seconds] [keystrokes per second and person]
import { WebSocket } from 'ws';
import { Session } from '../src/session.ts';

const [base = 'http://localhost:8080', peopleArg = '40', secondsArg = '20', rateArg = '4'] = process.argv.slice(2);
const name = `meeting-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sentAt = new Map<string, number>();
const delays: number[] = [];
let reconnects = 0;
let closing = false;

const sessions = Array.from({ length: Number(peopleArg) }, () => new Session(name, Math.random().toString(36).slice(2).padEnd(12, '0').slice(0, 12)));
function online(session: Session) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  ws.on('open', () => session.connected((m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m))));
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString());
    session.receive(message);
    if (message.t !== 'batches') return;
    for (const b of message.batches) if (b.site !== session.site && sentAt.has(`${b.site} ${b.n}`)) delays.push(performance.now() - sentAt.get(`${b.site} ${b.n}`)!);
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    session.disconnected();
    if (closing) return;
    reconnects++;
    setTimeout(() => online(session), 200 + Math.random() * 500);
  });
}
sessions.forEach(online);
while (!sessions.every((s) => s.ready)) await sleep(50);

const end = Date.now() + Number(secondsArg) * 1000;
await Promise.all(sessions.map(async (session) => {
  for (let n = 1; Date.now() < end; n++) {
    await sleep((1000 / Number(rateArg)) * (0.5 + Math.random()));
    const chars = session.doc.chars();
    const at = Math.floor(Math.random() * (chars.length + 1));
    if (chars.length > 5 && Math.random() < 0.2) chars.splice(at % chars.length, 1);
    else chars.splice(at, 0, 'abcdefghijklmnopqrstuvwxyz'[n % 26]);
    sentAt.set(`${session.site} ${n}`, performance.now());
    session.edit(chars.join(''));
  }
}));
const same = () => sessions.every((s) => s.ready && s.unsent === 0 && s.seq === sessions[0].seq);
for (let i = 0; i < 200 && !same(); i++) await sleep(100);
const texts = new Set(sessions.map((s) => s.doc.text()));
delays.sort((a, b) => a - b);
console.log(`${sentAt.size} edits by ${sessions.length} people, ${delays.length} deliveries, ${reconnects} reconnects`);
console.log(`Keystroke to other screens: p50 ${delays[delays.length >> 1].toFixed(0)} ms, p99 ${delays[Math.floor(delays.length * 0.99)].toFixed(0)} ms`);
const ok = same() && texts.size === 1 && sessions[0].seq === sentAt.size;
console.log(ok ? `OK: all copies equal, ${sessions[0].doc.chars().length} characters, no edit lost` : `DIFFERENT: ${texts.size} texts, ${sessions[0].seq} of ${sentAt.size} edits stored`);
closing = true;
process.exit(ok ? 0 : 1);
