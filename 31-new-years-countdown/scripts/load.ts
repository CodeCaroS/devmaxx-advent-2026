// One wave: people have their card on the phone, midnight comes, all want to read, clink glasses and write back.
// Start with TRIAL=1, so that a midnight can be made up. Usage: npm run load -- [base] [people] [seconds until midnight]
import { clockOffset, fetchKey, newId, open, patient } from '../public/card.js';

const [base = 'http://localhost:8080', peopleArg = '3000', waitArg = '15'] = process.argv.slice(2);
const people = Number(peopleArg);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (list: number[], q: number) => Math.round(list.sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))]);
const seen: Record<string, number> = {};
const write = (id: string, text: string, opensAt: number) =>
  patient(async () => {
    const res = await fetch(`${base}/cards/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'Load', text, opensAt }) });
    seen[res.status] = (seen[res.status] ?? 0) + 1;
    return res;
  });

const offset = await clockOffset(base);
const now = () => Date.now() + offset;
const opensAt = Math.ceil(now() / 1000) * 1000 + Number(waitArg) * 1000;
// A tenth of the cards goes to everybody in a group chat, the rest to one person each.
const popular = Array.from({ length: 10 }, newId);
const ids = Array.from({ length: people }, (_, i) => (i % 10 === 0 ? popular[(i / 10) % 10] : newId()));
let started = performance.now();
const answers = await Promise.all([...new Set(ids)].map((id) => write(id, `Hallo ${id}`, opensAt)));
if (answers.some((r) => r.status !== 201)) throw new Error('Cards were refused. Is TRIAL=1 set?');
console.log(`${answers.length} cards written in ${Math.round(performance.now() - started)} ms`);

started = performance.now();
const sealed = await Promise.all(ids.map(async (id) => ((await (await patient(() => fetch(`${base}/cards/${id}`))).json()) as { sealed: string }).sealed));
console.log(`${people} people loaded their card in ${Math.round(performance.now() - started)} ms, ${Math.round((opensAt - now()) / 1000)} s before midnight`);
if (now() > opensAt - 1000) throw new Error('Too late, give it more seconds until midnight');

// Somebody impatient asks all the time.
let refused = 0;
let firstKey = 0;
const impatient = (async () => {
  while (!firstKey) {
    const res = await fetch(`${base}/keys/${opensAt}`).catch(() => null);
    await res?.arrayBuffer();
    if (res?.ok) firstKey = now() - opensAt;
    else refused++;
    await sleep(10);
  }
})();

const afterMidnight: number[] = [];
const waiting: number[] = [];
const clinking: number[] = [];
const writing: number[] = [];
let wrong = 0;
await sleep(opensAt - now());
await Promise.all(ids.map(async (id, i) => {
  await sleep(Math.random() * 2000); // as the page does
  let from = performance.now();
  const card = await open(sealed[i], await fetchKey(opensAt, base));
  waiting.push(performance.now() - from);
  afterMidnight.push(now() - opensAt);
  if (card.text !== `Hallo ${id}`) wrong++;
  from = performance.now();
  await patient(() => fetch(`${base}/cards/${id}/clinks`, { method: 'POST' }));
  clinking.push(performance.now() - from);
  from = performance.now();
  await write(newId(), 'Danke, dir auch!', opensAt);
  writing.push(performance.now() - from);
}));
const seconds = (now() - opensAt) / 1000;
await impatient;
console.log(`Key refused ${refused} times, first given ${Math.round(firstKey)} ms after midnight`);
console.log(`Greeting readable: p50 ${at(afterMidnight, 0.5)} ms, p99 ${at(afterMidnight, 0.99)} ms, last ${at(afterMidnight, 1)} ms after midnight; of that waiting for the key p50 ${at(waiting, 0.5)} ms, p99 ${at(waiting, 0.99)} ms`);
console.log(`Clinking: p50 ${at(clinking, 0.5)} ms, p99 ${at(clinking, 0.99)} ms; writing back: p50 ${at(writing, 0.5)} ms, p99 ${at(writing, 0.99)} ms; everything done after ${seconds.toFixed(1)} s ${JSON.stringify(seen)}`);

await sleep(2500); // shown numbers are up to a second old
let clinks = 0;
for (const id of new Set(ids)) clinks += ((await (await patient(() => fetch(`${base}/cards/${id}/clinks`))).json()) as { clinks: number }).clinks;
console.log(`${clinks} of ${people} clinks counted, ${wrong} wrong greetings`);
if (wrong || clinks !== people || firstKey < -20) throw new Error('Mistakes found');
console.log('OK');
