// The 9:00 rush: thousands of jobs, all due at the same second. Kill a worker in the middle.
// Usage: npm run load -- [base] [jobs]
const [base = 'http://localhost:8080', jobsArg = '6000'] = process.argv.slice(2);
const count = Number(jobsArg);
const run = Date.now().toString(36);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = new Date(Date.now() + 15_000);
const ids: string[] = [];
let next = 0;
await Promise.all(Array.from({ length: 50 }, async () => {
  while (next < count) {
    const i = next++;
    // One in twenty fails twice before it works.
    const job = i % 20 ? { handler: 'email', payload: { to: `user-${i}` } } : { handler: 'webhook', payload: { url: `hook-${i}`, failures: 2 } };
    const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...job, key: `${run}-${i}`, at: at.toISOString() }) });
    ids.push(((await res.json()) as any).id);
  }
}));
if (Date.now() > at.getTime()) throw new Error('Creating the jobs took too long, use fewer');
console.log(`${ids.length} jobs due at ${at.toISOString()}`);
await sleep(at.getTime() - Date.now());

const open = new Set(ids);
const late: number[] = [];
let attempts = 0;
let rescued = 0;
for (const end = Date.now() + 90_000; open.size && Date.now() < end; await sleep(500)) {
  for (const batch = [...open]; batch.length; ) {
    await Promise.all(batch.splice(0, 100).map(async (id) => {
      const job: any = await (await fetch(`${base}/jobs/${id}`)).json();
      if (job.status !== 'done') return;
      open.delete(id);
      late.push(Date.parse(job.finishedAt) - at.getTime());
      attempts += job.attempt;
      if (job.handler === 'email' && job.attempt > 1) rescued++;
    }));
  }
}
late.sort((a, b) => a - b);
console.log(`Finished after the due time: p50 ${(late[late.length >> 1] / 1000).toFixed(1)} s, p99 ${(late[Math.floor(late.length * 0.99)] / 1000).toFixed(1)} s, last ${(late.at(-1)! / 1000).toFixed(1)} s`);
console.log(`${attempts} attempts for ${ids.length} jobs, ${rescued} taken over from a dead worker, ${open.size} not finished`);
process.exit(open.size ? 1 : 0);
