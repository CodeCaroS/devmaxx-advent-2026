// Customers order, change and read while you add a shard in a second terminal. At the end every order is checked.
// Usage: npm run load -- [base] [parallel] [seconds]
const [base = 'http://localhost:8080', parallelArg = '40', secondsArg = '30'] = process.argv.slice(2);
const end = Date.now() + Number(secondsArg) * 1000;
const truth = new Map<string, string>();
const times: Record<string, number[]> = { create: [], update: [], get: [], recent: [] };
let failed = 0;

async function call(kind: string, method: string, path: string, body?: unknown): Promise<any> {
  const started = performance.now();
  const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
  const value = res?.ok ? await res.json() : (await res?.body?.cancel(), null);
  times[kind].push(performance.now() - started);
  if (!value) failed++;
  return value;
}

const shards = async () => ((await (await fetch(`${base}/shards`)).json()) as any[]).map((s) => `${s.shard}: ${s.buckets} buckets, ${s.orders} orders`).join(' | ');
console.log('Before', await shards());
await Promise.all(Array.from({ length: Number(parallelArg) }, async (_, w) => {
  for (let i = 0; Date.now() < end; i++) {
    const order = await call('create', 'POST', '/orders', { customerId: `load-${w}-${i % 50}`, totalCents: 1 + i });
    if (!order) continue;
    truth.set(order.id, 'open');
    if (await call('update', 'POST', `/orders/${order.id}/status`, { status: 'packed' })) truth.set(order.id, 'packed');
    else truth.delete(order.id); // no answer: either state would be right
    const seen = await call('get', 'GET', `/orders/${order.id}`);
    if (seen && truth.has(order.id) && seen.status !== truth.get(order.id)) throw new Error(`Stale read of ${order.id}`);
    if (i % 10 === 0) await call('recent', 'GET', '/orders?limit=20');
  }
}));
console.log('After ', await shards());
for (const [kind, list] of Object.entries(times)) {
  list.sort((a, b) => a - b);
  console.log(kind.padEnd(7), String(list.length).padStart(6), 'requests, p50', list[list.length >> 1].toFixed(1), 'ms, p99', list[Math.floor(list.length * 0.99)].toFixed(1), 'ms, max', list.at(-1)!.toFixed(0), 'ms');
}
let wrong = 0;
const ids = [...truth.keys()];
while (ids.length) {
  await Promise.all(ids.splice(0, 100).map(async (id) => {
    const order: any = await (await fetch(`${base}/orders/${id}`)).json();
    if (order.status !== truth.get(id)) wrong++;
  }));
}
console.log(`${truth.size} orders checked, ${wrong} wrong or missing, ${failed} requests without a good answer`);
process.exit(wrong ? 1 : 0);
