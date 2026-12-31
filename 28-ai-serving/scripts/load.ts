// Launch day: people chat, each with three questions. Usage: npm run load -- [base] [people] [seconds over which they arrive]
import { randomUUID } from 'node:crypto';

const [base = 'http://localhost:8080', peopleArg = '200', overArg = '30'] = process.argv.slice(2);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (list: number[], q: number) => Math.round(list.sort((a, b) => a - b)[Math.floor((list.length - 1) * q)] ?? 0);
const first: number[] = [];
const gaps: number[] = [];
const seen: Record<string, number> = {};
let words = 0;
const began = performance.now();

async function person() {
  await sleep(Math.random() * Number(overArg) * 1000);
  const [user, conversation] = [randomUUID(), randomUUID()];
  const messages: string[] = [];
  for (let round = 0; round < 3; round++) {
    const question = Array.from({ length: 20 + Math.floor(Math.random() * 200) }, () => Math.random().toString(36).slice(2, 8)).join(' ');
    for (;;) {
      const asked = performance.now();
      const res = await fetch(`${base}/chat`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': user }, body: JSON.stringify({ conversation, messages: [...messages, question] }) }).catch(() => null);
      if (!res?.ok) {
        seen[res?.status ?? 'error'] = (seen[res?.status ?? 'error'] ?? 0) + 1;
        await sleep(3000 + Math.random() * 2000);
        continue;
      }
      let [text, last, end, rest] = ['', 0, '', ''];
      try {
        for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
          const events = (rest + chunk).split('\n\n');
          rest = events.pop()!;
          for (const data of events) {
            const piece = JSON.parse(data.slice(6));
            if (piece.end) end = piece.end;
            else {
              const now = performance.now();
              if (last) gaps.push(now - last);
              else first.push(now - asked);
              last = now;
              text += piece.text;
              words++;
            }
          }
        }
      } catch {}
      seen[end || 'broken'] = (seen[end || 'broken'] ?? 0) + 1;
      messages.push(question, text);
      break;
    }
    await sleep(2000 + Math.random() * 4000);
  }
}
await Promise.all(Array.from({ length: Number(peopleArg) }, person));
const seconds = (performance.now() - began) / 1000;
console.log(`first word: p50 ${at(first, 0.5)} ms, p95 ${at(first, 0.95)} ms, p99 ${at(first, 0.99)} ms`);
console.log(`between words: p50 ${at(gaps, 0.5)} ms, p99 ${at(gaps, 0.99)} ms, longest ${at(gaps, 1)} ms`);
console.log(`${Math.round(words / seconds)} words/s, ${JSON.stringify(seen)}`);
if (seen.broken) throw new Error('Broken answers');
console.log('OK');
