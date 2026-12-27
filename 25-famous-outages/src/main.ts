import { outages } from './simulations.ts';

const number = (n: number) => n.toLocaleString('en');
console.log(`${'Outage'.padEnd(32)}${'as it was'.padStart(12)}${'protected'.padStart(12)}  damage in the model`);
for (const outage of outages) {
  console.log(`${outage.name.padEnd(32)}${number(outage.run(false)).padStart(12)}${number(outage.run(true)).padStart(12)}  ${outage.unit}`);
}
