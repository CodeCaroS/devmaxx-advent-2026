// The last half hour of a season: everybody submits scores and looks at the ranking all the time.
// Usage: npm run load -- [base] [parallel] [seconds]
const [base = 'http://localhost:8080', parallelArg = '60', secondsArg = '20'] = process.argv.slice(2);
const run = Date.now().toString(36);
const end = Date.now() + Number(secondsArg) * 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const times: Record<string, number[]> = { submit: [], top: [], around: [] };
const best = new Map<string, number>();
const failures: Record<string, number> = {};

async function call(kind: string, method: string, path: string, body?: unknown): Promise<any> {
  const started = performance.now();
  const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
  const value = res?.ok ? await res.json() : (await res?.body?.cancel(), null);
  if (value) times[kind].push(performance.now() - started);
  else failures[`${kind} ${res?.status ?? 'no answer'}`] = (failures[`${kind} ${res?.status ?? 'no answer'}`] ?? 0) + 1;
  return value;
}
await Promise.all(Array.from({ length: Number(parallelArg) }, async (_, w) => {
  while (Date.now() < end) {
    const player = `${run}-${w}-${Math.floor(Math.random() * 20)}`;
    const score = Math.floor(Math.random() * 1_200_000);
    if (await call('submit', 'POST', '/scores', { player, score })) best.set(player, Math.max(best.get(player) ?? 0, score));
    await call('top', 'GET', '/seasons/current/top?limit=10');
    await call('around', 'GET', `/seasons/current/players/${player}?neighbours=5`);
  }
}));
await sleep(2500);
let wrong = 0;
for (const [player, score] of best) {
  const res = await fetch(`${base}/seasons/current/players/${player}`);
  if (((await res.json()) as any).me?.score !== score) wrong++;
}
const { total } = (await (await fetch(`${base}/seasons/current/top`)).json()) as any;
console.log(`${total} players in the ranking`);
for (const [kind, list] of Object.entries(times)) {
  list.sort((a, b) => a - b);
  console.log(kind.padEnd(7), String(list.length).padStart(6), 'requests, p50', list[list.length >> 1].toFixed(1), 'ms, p99', list[Math.floor(list.length * 0.99)].toFixed(1), 'ms');
}
console.log('Failures', failures);
console.log(wrong ? `${wrong} of ${best.size} players with a wrong score` : `OK: all ${best.size} players show their best score`);
process.exit(wrong ? 1 : 0);
