// The same rush for one GPU, handled in five ways. Runs in simulated time, so it takes seconds and always gives the same result.
import { createEngine, type EngineOptions } from '../src/engine.ts';

const ways: [string, EngineOptions][] = [
  ['Eine Antwort nach der anderen', { maxRunning: 1, chunks: false, caching: false }],
  ['Feste Gruppen von 16', { maxRunning: 16, refill: false, chunks: false, caching: false }],
  ['Laufend nachfüllen', { chunks: false, caching: false }],
  ['... Fragen in Stücken lesen', { caching: false }],
  ['... Anfänge wiederverwenden', {}],
];
const PEOPLE = Number(process.argv[2] ?? 100);
const at = (list: number[], q: number) => list.sort((a, b) => a - b)[Math.floor((list.length - 1) * q)];

function run(options: EngineOptions) {
  let state = 7;
  const random = () => (state = (state * 16807) % 2147483647) / 2147483647;
  const words = (n: number, name: string) => Array.from({ length: n }, (_, i) => ` ${name}${i}`);
  const system = words(400, 's');
  const engine = createEngine(options);
  let now = 0;
  const first: number[] = [];
  const gaps: number[] = [];
  let written = 0;
  let open = 0;
  const events: { at: number; go(): void }[] = [];
  // Everybody asks three times, and each question brings the conversation so far along.
  function ask(person: number, round: number, history: string[]) {
    const question = words(round === 0 && random() < 0.15 ? 3000 : 20 + Math.floor(random() * 200), `p${person}r${round}w`);
    const prompt = [...system, ...history, ...question];
    const asked = now;
    let last = 0;
    const answer: string[] = [];
    open++;
    engine.add({
      id: `${person}-${round}`, prompt, shared: system.length, owner: `p${person}`, maxTokens: 400,
      onToken(text) {
        if (last) gaps.push(now - last);
        else first.push(now - asked);
        last = now;
        answer.push(text);
        written++;
      },
      onEnd() {
        open--;
        if (round < 2) events.push({ at: now + 3000 + random() * 5000, go: () => ask(person, round + 1, [...history, ...question, ...answer]) });
      },
    });
  }
  for (let p = 0; p < PEOPLE; p++) events.push({ at: random() * 20_000, go: () => ask(p, 0, []) });
  while (events.length || open) {
    for (const e of events.filter((x) => x.at <= now)) events.splice(events.indexOf(e), 1), e.go();
    const step = engine.step();
    if (!step) {
      now = Math.min(...events.map((e) => e.at));
      continue;
    }
    now += step.ms;
    step.deliver();
  }
  return { first, gaps, seconds: now / 1000, written, count: engine.count };
}

console.log(`${PEOPLE} Personen, je drei Fragen, eine GPU\n`);
console.log('| | Erstes Wort p50 / p95 | Pause zwischen Wörtern p50 / p99,9 | Wörter je Sekunde | Alles fertig nach |\n| --- | --- | --- | --- | --- |');
for (const [name, options] of ways) {
  const r = run(options);
  const s = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace('.', ',')} s`);
  console.log(`| ${name} | ${s(at(r.first, 0.5))} / ${s(at(r.first, 0.95))} | ${s(at(r.gaps, 0.5))} / ${s(at(r.gaps, 0.999))} | ${Math.round(r.written / r.seconds)} | ${s(r.seconds * 1000)} |`);
  if (process.env.DEBUG) console.log(r.count);
}
