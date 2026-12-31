// The open: everybody has placed orders before, then the bell rings. Usage: npm run load -- [base] [traders] [seconds]
const [base = 'http://localhost:8080', tradersArg = '100', secondsArg = '15'] = process.argv.slice(2);
const admin = { authorization: `Bearer ${process.env.ADMIN_TOKEN ?? 'only-for-local-trials'}` };
async function call(method: string, path: string, body?: object, headers: Record<string, string> = admin) {
  const res = await fetch(base + path, { method, headers: { ...headers, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok && res.status !== 409) throw new Error(`${path}: ${res.status} ${text}`);
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const symbol = Array.from({ length: 6 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
const run = Date.now().toString(36);
const traders = Array.from({ length: Number(tradersArg) }, (_, i) => `${run}-${i}`);
const before = (await call('GET', '/admin/totals')).body;
await call('POST', '/admin/shares', { symbol, reference: 10_000 });
await Promise.all(traders.map((account) => call('POST', '/admin/deposits', { id: 'd', account, cash: 1e9, symbol, shares: 100_000 })));

// One listener checks that the feed has no gaps in its order.
let [heard, last] = [0, 0];
const listening = new AbortController();
const feed = await fetch(`${base}/shares/${symbol}/feed`, { signal: listening.signal });
const following = (async () => {
  let rest = '';
  for await (const chunk of feed.body!.pipeThrough(new TextDecoderStream())) {
    const events = (rest + chunk).split('\n\n');
    rest = events.pop()!;
    for (const e of events) {
      const position = Number(/^id: (\d+)/.exec(e)![1]);
      if (position <= last && heard) throw new Error('Feed out of order');
      last = position;
      heard++;
    }
  }
})().catch((e) => e.name === 'AbortError' || Promise.reject(e));

const times: number[] = [];
const seen: Record<string, number> = {};
let n = 0;
async function place(account: string, side: string) {
  const began = performance.now();
  const { status, body } = await call('POST', '/orders', { id: `o${n++}`, symbol, side, quantity: 1 + Math.floor(Math.random() * 100), price: 9_900 + Math.floor(Math.random() * 200) }, { 'x-account': account });
  times.push(performance.now() - began);
  seen[status] = (seen[status] ?? 0) + 1;
  return body?.id as number | undefined;
}
await Promise.all(traders.map(async (account, i) => { for (let k = 0; k < 20; k++) await place(account, i % 2 ? 'buy' : 'sell'); }));
let began = performance.now();
const opened = (await call('POST', `/admin/shares/${symbol}/open`)).body;
console.log(`open with ${n} orders after ${Math.round(performance.now() - began)} ms at ${opened.last}`);
times.length = 0;
began = performance.now();
const end = Date.now() + Number(secondsArg) * 1000;
await Promise.all(traders.map(async (account) => {
  while (Date.now() < end) {
    const id = await place(account, Math.random() < 0.5 ? 'buy' : 'sell');
    if (id && Math.random() < 0.3) await call('DELETE', `/orders/${id}`, undefined, { 'x-account': account });
  }
}));
const seconds = (performance.now() - began) / 1000;
times.sort((a, b) => a - b);
console.log(`${Math.round(times.length / seconds)} orders/s, p50 ${times[times.length >> 1].toFixed(1)} ms, p99 ${times[Math.floor(times.length * 0.99)].toFixed(1)} ms, ${JSON.stringify(seen)}`);
await new Promise((resolve) => setTimeout(resolve, 200));
listening.abort();
await following;
const after = (await call('GET', '/admin/totals')).body;
console.log(`feed: ${heard} messages in order`);
if (after.wrong || after.cash !== before.cash + traders.length * 1e9 || after.shares[symbol] !== traders.length * 100_000) throw new Error(`The books are wrong: ${JSON.stringify(after)}`);
console.log('OK, not a cent and not a share missing');
