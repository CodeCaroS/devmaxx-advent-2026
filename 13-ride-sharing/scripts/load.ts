// Rush hour: many drivers ping and poll for offers while riders ask for cars and request rides.
// Usage: npm run load -- [base] [drivers] [seconds] [rideRequestsPerSecond] [pollMs] [pingMs]
const [base = 'http://localhost:8080', driversArg = '2000', secondsArg = '30', rateArg = '20', pollArg = '500', pingArg = '3000'] = process.argv.slice(2);
const drivers = Number(driversArg);
const seconds = Number(secondsArg);
const rate = Number(rateArg);
const pollMs = Number(pollArg);
const pingMs = Number(pingArg);

// A 15 km square over Berlin, about 10 cars per km2 at the default.
const box = { lat: [52.45, 52.58], lon: [13.28, 13.5] };
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const times: Record<string, number[]> = { ping: [], nearby: [], offer: [] };
const errors: Record<string, number> = {};
const percentile = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : NaN);

async function call(kind: string, method: string, path: string, body?: unknown) {
  const started = performance.now();
  try {
    const res = await fetch(base + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (res.status >= 500) errors[kind] = (errors[kind] ?? 0) + 1;
    if (kind in times) times[kind].push(performance.now() - started);
    return { status: res.status, body: text ? JSON.parse(text) : null };
  } catch {
    errors[kind] = (errors[kind] ?? 0) + 1;
    return { status: 0, body: null };
  }
}

const requestedAt = new Map<string, number>(); // ride id -> when the rider asked
const offeredAfter = new Map<string, number>();
const accepted: { ride: string; driver: string }[] = [];
let running = true;

async function driver(n: number) {
  const id = `load-driver-${n}`;
  let lat = rand(...(box.lat as [number, number]));
  let lon = rand(...(box.lon as [number, number]));
  const ping = async () => {
    await sleep(Math.random() * pingMs); // drivers do not all start in the same millisecond
    while (running) {
      lat += rand(-0.0003, 0.0003);
      lon += rand(-0.0003, 0.0003);
      await call('ping', 'POST', `/drivers/${id}/location`, { lat, lon, ts: Date.now() });
      await sleep(pingMs);
    }
  };
  const poll = async () => {
    await sleep(Math.random() * pollMs);
    while (running) {
      const { status, body } = await call('poll', 'GET', `/drivers/${id}/offer`);
      if (status === 200) {
        const t = requestedAt.get(body.rideId);
        if (t !== undefined && !offeredAfter.has(body.rideId)) {
          offeredAfter.set(body.rideId, performance.now() - t);
          times.offer.push(performance.now() - t);
        }
        const roll = Math.random();
        if (roll < 0.7) {
          const res = await call('answer', 'POST', `/rides/${body.rideId}/accept`, { driverId: id });
          if (res.status === 200) {
            accepted.push({ ride: body.rideId, driver: id });
            await sleep(300);
            await call('answer', 'POST', `/rides/${body.rideId}/pickup`, { driverId: id });
            await sleep(300);
            await call('answer', 'POST', `/rides/${body.rideId}/complete`, { driverId: id });
          }
        } else if (roll < 0.9) {
          await call('answer', 'POST', `/rides/${body.rideId}/decline`, { driverId: id });
        } // else: ignore, the offer times out
      }
      await sleep(pollMs);
    }
  };
  await Promise.all([ping(), poll()]);
}

const fleet = Array.from({ length: drivers }, (_, n) => driver(n));
await sleep(Math.max(4000, pingMs + 1000)); // every driver has pinged at least once

const rides: string[] = [];
const started = performance.now();
let sent = 0;
while (performance.now() - started < seconds * 1000) {
  const lat = rand(...(box.lat as [number, number]));
  const lon = rand(...(box.lon as [number, number]));
  void call('nearby', 'GET', `/drivers/nearby?lat=${lat}&lon=${lon}&radius=1000&limit=10`);
  void (async () => {
    const t = performance.now();
    const { status, body } = await call('ride', 'POST', '/rides', { riderId: `load-rider-${sent}`, lat, lon });
    if (status === 201) {
      requestedAt.set(body.id, t);
      rides.push(body.id);
    }
  })();
  sent++;
  await sleep(1000 / rate);
}
await sleep(3000);
running = false;
await Promise.all(fleet);

const summary = (name: string, xs: number[]) =>
  console.log(`${name.padEnd(8)} n=${String(xs.length).padStart(6)}  p50 ${percentile(xs, 0.5).toFixed(1)} ms  p99 ${percentile(xs, 0.99).toFixed(1)} ms  max ${Math.max(...xs).toFixed(1)} ms`);
console.log(`${drivers} drivers (ping every ${pingMs} ms, poll every ${pollMs} ms), ${rate} ride requests/s for ${seconds} s, ${sent} requests sent`);
for (const [name, xs] of Object.entries(times)) summary(name === 'offer' ? 'to offer' : name, xs);
console.log(`errors (5xx or network): ${JSON.stringify(errors)}`);

const states: Record<string, number> = {};
for (let i = 0; i < rides.length; i += 100) {
  await Promise.all(rides.slice(i, i + 100).map(async (id) => {
    const { body } = await call('check', 'GET', `/rides/${id}`);
    const state = body?.status ?? 'unreadable';
    states[state] = (states[state] ?? 0) + 1;
  }));
}
console.log(`ride states: ${JSON.stringify(states)}`);
const perDriver = new Map<string, number>();
for (const a of accepted) perDriver.set(a.driver, (perDriver.get(a.driver) ?? 0) + 1);
const { body: audit } = await call('audit', 'GET', '/audit');
console.log(`accepted ${accepted.length} rides by ${perDriver.size} drivers; overlapping rides of one driver (server audit): ${audit?.overlappingDriverRides}`);
process.exit(audit?.overlappingDriverRides === 0 ? 0 : 1);
