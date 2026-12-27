// Sale day: many orders, impatient clients that send the same request twice, and a provider that loses answers.
// Usage: npm run load -- [base] [provider] [orders] [parallel]
const [base = 'http://localhost:8080', provider = 'http://localhost:8215', ordersArg = '2000', parallelArg = '50'] = process.argv.slice(2);
const orders = Number(ordersArg);
const run = Date.now().toString(36);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const times: number[] = [];
const statuses: Record<string, number> = {};
const paid: string[] = [];
let retries = 0;

async function post(path: string, key: string, body: unknown) {
  // A 502 from the load balancer says nothing about the money either. The same key makes trying again safe.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) }).catch(() => null);
    if (res && res.status < 500) return { status: res.status, body: (await res.json()) as any };
    await res?.body?.cancel();
    retries++;
    if (attempt === 20) throw new Error(`Gave up on ${path}: ${res?.status ?? 'no answer'}`);
    await sleep(200 * Math.random() * attempt);
  }
}

let next = 0;
await Promise.all(Array.from({ length: Number(parallelArg) }, async () => {
  while (next < orders) {
    const i = next++;
    const body = { orderId: `${run}-${i}`, amountCents: 500 + ((i * 37) % 20_000) };
    const key = `${run}-key-${i}`;
    const started = performance.now();
    // Every fifth client double-clicks.
    const [answer] = await Promise.all(Array.from({ length: i % 5 === 0 ? 2 : 1 }, () => post('/payments', key, body)));
    times.push(performance.now() - started);
    statuses[answer.status] = (statuses[answer.status] ?? 0) + 1;
    if (answer.status === 201 && i % 10 === 0) paid.push(answer.body.id);
  }
}));
for (const id of paid) await post(`/payments/${id}/refunds`, `${run}-refund-${id}`, { amountCents: 100 });

let audit: any;
for (let i = 0; i < 60; i++) {
  audit = await (await fetch(`${base}/audit`)).json();
  if (audit.open === 0) break;
  await sleep(1000);
}
const report: any = await (await fetch(`${provider}/report`)).json();
times.sort((a, b) => a - b);
console.log('Answers', statuses, 'retries', retries, 'p50', Math.round(times[Math.floor(times.length / 2)]), 'ms, p99', Math.round(times[Math.floor(times.length * 0.99)]), 'ms');
console.log('Our books', audit);
console.log('Provider ', report);
const difference = Number(audit.accounts.provider_receivable) - (report.chargedCents - report.refundedCents);
console.log(difference === 0 && audit.sum === 0 && audit.open === 0 && audit.unbooked === 0 ? 'OK: both books agree to the cent' : `MISMATCH: ${difference} cents, ${audit.open} open`);
process.exit(difference === 0 && audit.sum === 0 && audit.open === 0 ? 0 : 1);
