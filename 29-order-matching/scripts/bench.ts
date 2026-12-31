// How fast is the engine itself, without network? Usage: npm run bench -- [orders]
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, type Command } from '../src/engine.ts';
import { openExchange } from '../src/exchange.ts';

const n = Number(process.argv[2] ?? 500_000);
const setup: Command[] = [
  { type: 'list', symbol: 'X', reference: 10_000 },
  ...Array.from({ length: 1000 }, (_, i): Command => ({ type: 'deposit', id: 'd', account: `a${i}`, cash: 1e12, symbol: 'X', shares: 1e9 })),
  { type: 'open', symbol: 'X' },
];
const orders = Array.from({ length: n }, (_, i): Command => ({ type: 'place', id: `o${i}`, account: `a${i % 1000}`, symbol: 'X', side: Math.random() < 0.5 ? 'buy' : 'sell', quantity: 1 + Math.floor(Math.random() * 100), price: 9_900 + Math.floor(Math.random() * 200) }));

const engine = createEngine();
for (const c of setup) engine.apply(c);
const times = new Float64Array(n);
let began = performance.now();
orders.forEach((c, i) => {
  const t = performance.now();
  engine.check(c);
  engine.apply(c);
  times[i] = performance.now() - t;
});
const report = (what: string, count = n) => console.log(`${what}: ${Math.round(count / ((performance.now() - began) / 1000)).toLocaleString('de-DE')} je Sekunde`);
report('Engine allein');
times.sort();
console.log(`  p50 ${(times[Math.floor(n / 2)] * 1000).toFixed(1)} µs, p99 ${(times[Math.floor(n * 0.99)] * 1000).toFixed(1)} µs, längste ${times[n - 1].toFixed(1)} ms`);

const folder = await mkdtemp(join(tmpdir(), 'bench-'));
try {
  const exchange = await openExchange(join(folder, 'journal'));
  for (const c of setup) await exchange.run(c);
  began = performance.now();
  let next = 0;
  await Promise.all(Array.from({ length: 1000 }, async () => {
    while (next < n) await exchange.run(orders[next++]);
  }));
  report('Mit Journal auf der Platte, 1.000 gleichzeitig');
  await exchange.close();
  began = performance.now();
  const again = await openExchange(join(folder, 'journal'));
  report('Neustart aus dem Journal', again.engine.count());
  if (again.engine.dump() !== exchange.engine.dump()) throw new Error('Not the same after the restart');
  await again.close();
} finally {
  await rm(folder, { recursive: true });
}
