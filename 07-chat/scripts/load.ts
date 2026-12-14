// Chat load and chaos test. Usage: npm run load -- [base] [clients] [steadyMessages] [chaosSeconds]
// Phase 1: everyone sends at a steady pace, we measure send-to-receive latency.
// Phase 2: connections are cut at random while sending goes on; devices queue offline, reconnect, resend.
// Afterwards every device must have seen seq 1..N of every conversation exactly once and in order.
import WebSocket from 'ws';

const [base = 'http://localhost:8080', clientArg = '60', steadyArg = '30', chaosArg = '8'] = process.argv.slice(2);
const clients = Number(clientArg);
const steady = Number(steadyArg);
const chaosMs = Number(chaosArg) * 1000;
const GROUP = 4;
const run = Date.now().toString(36);
const wsBase = base.replace(/^http/, 'ws');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const post = async (path: string, body: object, token?: string) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  return res.json();
};

type Item = { conv: string; id: string; body: string; acked: boolean; seq?: number; sentAt?: number };
const sentAt = new Map<string, number>(); // conv|from|id -> time of the first send
const latencies: number[] = [];
const ackTimes: number[] = [];
const totals = { cuts: 0, resends: 0, duplicateAcks: 0, duplicates: 0, gaps: 0, idMismatch: 0, errors: 0 };
const replicas = new Map<string, number>();
const acked = new Map<string, Map<number, string>>(); // conv -> seq -> id of the sender
let measuring = true;
let stopSending = false;

function device(user: string, token: string, convs: string[]) {
  const last = new Map(convs.map((c) => [c, 0]));
  const seen = new Map<string, number[]>(convs.map((c) => [c, []]));
  const outbox: Item[] = [];
  let ws: WebSocket | undefined;
  let counter = 0;
  let wantOpen = true;

  const dev = {
    user,
    last,
    seen,
    outbox,
    online: () => ws?.readyState === WebSocket.OPEN,
    connect() {
      const socket = (ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(token)}`));
      socket.on('open', () => {
        for (const conv of convs) socket.send(JSON.stringify({ t: 'sync', conv, after: last.get(conv) }));
        // Everything not acknowledged goes out again with the same id.
        for (const item of outbox) if (!item.acked) (totals.resends++, dev.transmit(item));
      });
      socket.on('message', (data) => {
        const m = JSON.parse(data.toString());
        if (m.t === 'hello') replicas.set(m.replica, (replicas.get(m.replica) ?? 0) + 1);
        else if (m.t === 'msg') {
          const expected = last.get(m.conv)! + 1;
          if (m.seq < expected) return void totals.duplicates++;
          if (m.seq > expected) return void totals.gaps++;
          last.set(m.conv, m.seq);
          seen.get(m.conv)!.push(m.seq);
          const t0 = sentAt.get(`${m.conv}|${m.from}|${m.id}`);
          if (measuring && t0 !== undefined && m.from !== user) latencies.push(performance.now() - t0);
        } else if (m.t === 'ack') {
          const item = outbox.find((i) => i.id === m.id);
          if (!item) return;
          if (m.duplicate) totals.duplicateAcks++;
          if (item.seq !== undefined && item.seq !== m.seq) totals.idMismatch++;
          item.acked = true;
          item.seq = m.seq;
          if (measuring) ackTimes.push(performance.now() - item.sentAt!);
          const bySeq = acked.get(m.conv) ?? new Map();
          acked.set(m.conv, bySeq);
          if (bySeq.has(m.seq) && bySeq.get(m.seq) !== `${user}|${m.id}`) totals.idMismatch++;
          bySeq.set(m.seq, `${user}|${m.id}`);
        } else if (m.t === 'error') {
          // "unavailable" means nothing was stored: ask again with the same id after a pause.
          totals.errors++;
          const item = outbox.find((i) => i.id === m.id);
          if (item && !item.acked) setTimeout(() => !item.acked && dev.transmit(item), 1000);
          // A failed sync leaves the connection without live delivery: ask again.
          else if (!m.id && m.conv) setTimeout(() => dev.online() && ws!.send(JSON.stringify({ t: 'sync', conv: m.conv, after: last.get(m.conv) })), 1000);
        }
      });
      socket.on('error', () => {});
      socket.on('close', async () => {
        if (!wantOpen) return;
        await sleep(200 + Math.random() * 1300); // a tunnel
        if (wantOpen) dev.connect();
      });
    },
    transmit(item: Item) {
      item.sentAt ??= performance.now();
      const key = `${item.conv}|${user}|${item.id}`;
      if (!sentAt.has(key)) sentAt.set(key, item.sentAt);
      if (dev.online()) ws!.send(JSON.stringify({ t: 'send', conv: item.conv, id: item.id, body: item.body }));
    },
    send() {
      const conv = convs[counter % convs.length];
      const item = { conv, id: `${run}-${user}-${counter++}`, body: `m${counter}`, acked: false };
      outbox.push(item);
      dev.transmit(item); // offline: stays in the outbox until the next connect
    },
    cut() {
      totals.cuts++;
      // Send and cut a few ms later: the server may store the message while its ack is lost on the way back.
      dev.send();
      const socket = ws;
      setTimeout(() => socket?.terminate(), Math.random() * 4);
    },
    stop() {
      wantOpen = false;
      ws?.terminate();
    },
  };
  return dev;
}

// Setup: one token per user, conversations of GROUP members.
const users = Array.from({ length: clients }, (_, i) => `u${run}-${i}`);
const tokens = new Map<string, string>();
for (const user of users) tokens.set(user, (await post('/api/token', { user })).token);
const convMembers = new Map<string, string[]>();
for (let i = 0; i < clients; i += GROUP) {
  const members = users.slice(i, i + GROUP);
  const conv = `load-${run}-${i / GROUP}`;
  await post('/api/conversations', { id: conv, members }, tokens.get(members[0]));
  convMembers.set(conv, members);
}
const devices = users.map((user) => device(user, tokens.get(user)!, [...convMembers].filter(([, m]) => m.includes(user)).map(([c]) => c)));
devices.forEach((d) => d.connect());
while (!devices.every((d) => d.online())) await sleep(50);
await sleep(300); // let the SUBSCRIBEs reach Redis

// Each device sends in its own loop (about every 150 ms).
const loops = devices.map(async (d) => {
  while (!stopSending) {
    d.send();
    await sleep(100 + Math.random() * 100);
  }
});

const t1 = performance.now();
await sleep(steady * 150);
measuring = false;
const steadySent = devices.reduce((n, d) => n + d.outbox.length, 0);
await sleep(500);
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const pct = (xs: number[], p: number) => sorted(xs)[Math.min(xs.length - 1, Math.floor(xs.length * p))].toFixed(1);
console.log(`replicas hit by the ${devices.length} connections: ${[...replicas].map(([r, n]) => `${r.slice(0, 12)}=${n}`).join(' ')}`);
console.log(`steady phase: ${steadySent} messages in ${((performance.now() - t1) / 1000).toFixed(1)} s, ${latencies.length} deliveries`);
console.log(`send-to-receive latency p50 ${pct(latencies, 0.5)} ms, p99 ${pct(latencies, 0.99)} ms, max ${pct(latencies, 1)} ms; send-to-ack p50 ${pct(ackTimes, 0.5)} ms, p99 ${pct(ackTimes, 0.99)} ms`);

// Chaos: cut about 10 % of the connections every 250 ms while everyone keeps sending.
const chaosEnd = performance.now() + chaosMs;
while (performance.now() < chaosEnd) {
  for (const d of devices) if (d.online() && Math.random() < 0.1) d.cut();
  await sleep(250);
}
stopSending = true;
await Promise.all(loops);

// Settle: everything acknowledged, every device at the newest seq of each conversation.
const expected = new Map<string, number>();
for (const d of devices) for (const item of d.outbox) expected.set(item.conv, (expected.get(item.conv) ?? 0) + 1);
const deadline = performance.now() + 30_000;
const settled = () => devices.every((d) => d.outbox.every((i) => i.acked) && [...d.last].every(([c, seq]) => seq === expected.get(c)));
while (!settled() && performance.now() < deadline) await sleep(100);

let problems = 0;
const fail = (text: string) => (problems++, console.log(`FAIL ${text}`));
for (const [conv, total] of expected) {
  const seqs = [...(acked.get(conv)?.keys() ?? [])].sort((a, b) => a - b);
  if (seqs.length !== total || seqs.some((s, i) => s !== i + 1)) fail(`${conv}: acked seqs are not 1..${total} (${seqs.length} acked)`);
  const stored = await (await fetch(`${base}/api/conversations/${conv}/messages?limit=500`, { headers: { authorization: `Bearer ${tokens.get(convMembers.get(conv)![0])}` } })).json();
  if (stored.messages.length !== total) fail(`${conv}: database holds ${stored.messages.length} of ${total}`);
}
for (const d of devices) {
  for (const [conv, seen] of d.seen) {
    const total = expected.get(conv) ?? 0;
    if (seen.length !== total || seen.some((s, i) => s !== i + 1)) fail(`${d.user} ${conv}: saw ${seen.length} of ${total}, or out of order`);
  }
}
const allSent = [...expected.values()].reduce((a, b) => a + b, 0);
console.log(`chaos phase: ${chaosMs / 1000} s, connections cut ${totals.cuts}, resends ${totals.resends}, resends the server already had stored ${totals.duplicateAcks}`);
console.log(`messages ${allSent} in ${expected.size} conversations; duplicates ${totals.duplicates}, gaps ${totals.gaps}, id/seq mismatches ${totals.idMismatch}, server errors ${totals.errors}`);
console.log(settled() ? 'all devices caught up' : 'FAIL not settled within 30 s');
console.log(problems === 0 && settled() && totals.duplicates + totals.gaps + totals.idMismatch === 0 ? 'RESULT ok: nothing missing, duplicated or out of order' : `RESULT FAILED (${problems} problems)`);
devices.forEach((d) => d.stop());
process.exit(problems === 0 && settled() ? 0 : 1);
