// Ticket rush: thousands of buyers arrive at once for a few hundred seats.
// Usage: npm run load -- [base] [buyers] [maxInFlight]
// Start the stack with SALE_START a little in the future to see everybody wait for the start.
const [base = 'http://localhost:8080', buyersArg = '3000', inFlightArg = '500'] = process.argv.slice(2);
const buyers = Number(buyersArg);

// One machine plays all buyers: this keeps nginx below its connection limit. Waiting time in this queue is not counted as latency.
let free = Number(inFlightArg);
const waiting: (() => void)[] = [];
const acquire = () => (free > 0 ? (free--, Promise.resolve()) : new Promise<void>((resolve) => waiting.push(resolve)));
const release = () => (waiting.length ? waiting.shift()!() : free++);

const latencies = new Map<string, number[]>();
const statuses = new Map<string, number>();
async function api(name: string, method: string, path: string, opts: { token?: string; body?: unknown; key?: string } = {}) {
  await acquire();
  const started = performance.now();
  try {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.key ? { 'idempotency-key': opts.key } : {}),
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as any;
    record(name, res.status, performance.now() - started);
    return { status: res.status, body };
  } catch {
    record(name, 0, performance.now() - started); // 0 = no answer
    return { status: 0, body: {} as any };
  } finally {
    release();
  }
}
function record(name: string, status: number, ms: number) {
  (latencies.get(name) ?? latencies.set(name, []).get(name)!).push(ms);
  statuses.set(`${name} ${status}`, (statuses.get(`${name} ${status}`) ?? 0) + 1);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const event = (await api('event', 'GET', '/api/event')).body;
if (!event.saleStart) throw new Error(`No ticket sale at ${base}`);
console.log(`${buyers} buyers, ${event.seatCount} seats, sale starts in ${Math.round((event.saleStart - event.serverTime) / 1000)} s`);

const confirmed: number[] = []; // every seat a buyer was told is theirs
const counts = { soldOut: 0, gaveUp: 0, conflicts: 0, limit: 0, refunded: 0, retries: 0, rejoined: 0 };
const waitMs: number[] = [];

async function buyer(i: number) {
  const arrived = performance.now();
  let ticket = '';
  let admission = '';
  const join = async () => {
    for (;;) {
      const r = await api('join', 'POST', '/api/queue/join');
      if (r.status === 201) return (ticket = r.body.ticket), r.body;
      await sleep(500 + Math.random() * 500);
    }
  };
  let status = await join();
  while (status.state !== 'admitted') {
    await sleep(status.pollMs ?? 1000); // the server decides how often to ask
    const r = await api('status', 'GET', '/api/queue/status', { token: ticket });
    if (r.status === 410) (counts.rejoined++, (status = await join()));
    else if (r.status === 200) status = r.body;
    else await sleep(1000);
  }
  admission = status.admission;
  waitMs.push(performance.now() - arrived);

  for (let attempt = 0; attempt < 8; attempt++) {
    const map = await api('seats', 'GET', '/api/seats');
    const open = (map.body.seats ?? []).filter((s: any) => s.state === 'free').map((s: any) => s.id);
    if (map.status === 200 && open.length === 0) {
      counts.soldOut++;
      await api('leave', 'POST', '/api/queue/leave', { token: admission });
      return;
    }
    if (!open.length) continue;
    // The front rows are popular: low indexes are chosen more often.
    const pick = () => open[Math.floor(Math.random() ** 2 * open.length)];
    const wanted = [...new Set(Array.from({ length: 1 + Math.floor(Math.random() * 2) }, pick))];
    // A lost answer may hide a successful hold. Asking again for the same seats is safe: a hold of one's own is simply renewed.
    let hold = await api('hold', 'POST', '/api/holds', { token: admission, body: { seatIds: wanted } });
    for (let again = 0; again < 3 && (hold.status === 0 || hold.status >= 500); again++) {
      await sleep(300);
      hold = await api('hold', 'POST', '/api/holds', { token: admission, body: { seatIds: wanted } });
    }
    if (hold.status === 409 && hold.body.error === 'seat_limit') return void counts.limit++;
    if (hold.status !== 200) {
      if (hold.status === 409) counts.conflicts++;
      await sleep(50 + Math.random() * 200);
      continue;
    }
    for (let retry = 0; retry < 6; retry++) {
      // Same key on every retry: a lost answer must never mean a second charge.
      const order = await api('order', 'POST', '/api/orders', { token: admission, key: `load-${i}-${attempt}`, body: { seatIds: wanted } });
      if (order.status === 200) return void confirmed.push(...order.body.seatIds);
      if (order.status === 409) return void counts.refunded++;
      if (order.status === 402) break;
      counts.retries++;
      await sleep(300);
    }
  }
  counts.gaveUp++;
  await api('leave', 'POST', '/api/queue/leave', { token: admission });
}

const started = performance.now();
await Promise.all(Array.from({ length: buyers }, (_, i) => buyer(i)));
const seconds = (performance.now() - started) / 1000;

const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
const stats = (a: number[]) => {
  a = [...a].sort((x, y) => x - y);
  return `p50 ${pct(a, 0.5).toFixed(0)} ms, p95 ${pct(a, 0.95).toFixed(0)} ms, p99 ${pct(a, 0.99).toFixed(0)} ms, max ${a.at(-1)!.toFixed(0)} ms`;
};
console.log(`\nFinished in ${seconds.toFixed(1)} s`);
for (const [name, a] of latencies) console.log(`${name.padEnd(7)} ${String(a.length).padStart(6)} requests  ${stats(a)}`);
console.log('\nAnswers (0 = no answer):', [...statuses].sort().map(([k, n]) => `${k}: ${n}`).join(' | '));
console.log('Buyers:', JSON.stringify(counts));
if (waitMs.length) console.log(`Wait until admission: ${stats(waitMs)}`);

// Proof: what buyers were told against what the database holds.
const sum = (await api('summary', 'GET', '/api/summary')).body;
const unique = new Set(confirmed).size;
const checks: [string, boolean][] = [
  [`no seat confirmed twice (${confirmed.length} confirmations, ${unique} different seats)`, confirmed.length === unique],
  [`seats sold in the database = seats confirmed to buyers (${sum.sold} = ${confirmed.length})`, sum.sold === confirmed.length],
  [`order items = distinct seats in order items (${sum.order_items} = ${sum.distinct_items})`, sum.order_items === sum.distinct_items && sum.order_items === sum.sold],
  [`money kept = price of sold seats (${sum.charged_cents} = ${sum.sold_cents} cents)`, sum.charged_cents === sum.sold_cents],
  [`charges - refunds = paid orders (${sum.charges} - ${sum.refunds}, ${sum.paid_orders} paid orders)`, sum.charges - sum.refunds === sum.paid_orders],
  // A seat can stay held (up to the hold time) when a buyer's connection broke at the wrong moment; it is not lost.
  [`every seat sold or still held when demand exceeds supply (${sum.sold} sold, ${sum.held} held, of ${sum.seats})`, sum.sold + sum.held === sum.seats || buyers * 1.5 < sum.seats],
];
for (const [text, ok] of checks) console.log(`${ok ? 'OK    ' : 'FAILED'} ${text}`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
