import { reviews } from './designs.ts';
import { explore } from './explore.ts';

const only = Number(process.argv[2] ?? 0);
if (!(Number.isInteger(only) && only >= 0 && only <= reviews.length)) throw new Error(`Usage: npm start -- [1 to ${reviews.length}]`);
reviews.forEach(({ title, goal, proposals }, i) => {
  if (only && only !== i + 1) return;
  console.log(`\n${i + 1}. ${title}\n   ${goal}`);
  for (const { name, design } of proposals) {
    const { states, mistake } = explore(design);
    console.log(`\n   ${mistake ? '✗' : '✓'} ${name}`);
    if (!mistake) console.log(`     Kein Fehler in allen ${states} Zuständen.`);
    else {
      mistake.path.forEach((event, n) => console.log(`     ${n + 1}. ${event}`));
      console.log(`     => ${mistake.what}`);
    }
  }
});
