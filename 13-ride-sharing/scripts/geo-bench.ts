// One geo key for everybody, or one per cell? Measures the search against both, with the same drivers.
// Usage (Redis is not published, so run it inside the compose network):
//   docker compose --profile test run --rm --no-deps test node scripts/geo-bench.ts [drivers] [searches]
import { connectRedis } from '../src/redis-geo.ts';

const drivers = Number(process.argv[2] ?? 20_000);
const searches = Number(process.argv[3] ?? 3000);
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const spots = Array.from({ length: drivers }, () => ({ lat: rand(52.3, 52.7), lon: rand(13.1, 13.7) })); // about 40 x 40 km

for (const cellDeg of [360, 1, 0.5]) {
  const { geo, client } = connectRedis(process.env.REDIS_URL ?? 'redis://localhost:6379', { cellDeg, staleMs: 60_000, timeoutMs: 2000 });
  await new Promise((resolve) => (client.isReady ? resolve(null) : client.once('ready', resolve)));
  const ts = Date.now();
  const pingTimes: number[] = [];
  for (let i = 0; i < drivers; i++) {
    const t = performance.now();
    await geo.ping(`bench-${i}`, spots[i].lat, spots[i].lon, ts);
    pingTimes.push(performance.now() - t);
  }
  const times: number[] = [];
  let found = 0;
  for (let i = 0; i < searches; i++) {
    const t = performance.now();
    found += (await geo.search(rand(52.3, 52.7), rand(13.1, 13.7), 1000, 10)).length;
    times.push(performance.now() - t);
  }
  const p = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * q)].toFixed(2);
  console.log(`cell ${String(cellDeg).padEnd(3)} deg: ${drivers} drivers, ping p50 ${p(pingTimes, 0.5)} p99 ${p(pingTimes, 0.99)} ms, search (1 km, 10) p50 ${p(times, 0.5)} p99 ${p(times, 0.99)} ms, ${(found / searches).toFixed(1)} found/search`);
  for (let i = 0; i < drivers; i++) await geo.remove(`bench-${i}`);
  client.destroy();
}
