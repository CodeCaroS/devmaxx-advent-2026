// Seeds normal users and one celebrity, then reads feeds while the celebrity keeps posting.
// Compares the Redis timeline path with the naive join query (?source=db).
// Usage: npm run load -- [base] [users] [followsPerUser] [postsPerUser] [reads]
// ID_OFFSET=<n> reuses the id range <n>+1 ... <n>+users, for example after the history step in the README.
const [base = 'http://localhost:8080', usersArg = '1000', followsArg = '40', postsArg = '30', readsArg = '3000'] = process.argv.slice(2);
const users = Number(usersArg);
const follows = Number(followsArg);
const postsEach = Number(postsArg);
const reads = Number(readsArg);
const HEAVY = 20; // users that follow many accounts: this is where the join gets slow
const HEAVY_FOLLOWS = 400;

// A fresh id range per run, so reruns do not mix with older data.
const offset = Number(process.env.ID_OFFSET ?? 1_000_000 + (Date.now() % 1_000_000) * 1000);
const celebrity = offset;
const normal = Array.from({ length: users }, (_, i) => offset + 1 + i);
const heavy = normal.slice(0, HEAVY);
const light = normal.slice(HEAVY);
const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];

const call = (method: string, path: string, user: number, body?: unknown) =>
  fetch(base + path, {
    method,
    headers: { 'x-user-id': String(user), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function parallel(total: number, workers: number, task: (i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let i = next++; i < total; i = next++) await task(i);
    }),
  );
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

async function measure(label: string, group: number[], source: string) {
  const times: number[] = [];
  let errors = 0;
  await parallel(reads, 16, async () => {
    const t = performance.now();
    const res = await call('GET', `/feed?limit=20${source}`, pick(group));
    await res.arrayBuffer();
    times.push(performance.now() - t);
    if (!res.ok) errors++;
  });
  times.sort((a, b) => a - b);
  console.log(`${label.padEnd(34)} p50 ${percentile(times, 0.5).toFixed(1).padStart(7)} ms   p99 ${percentile(times, 0.99).toFixed(1).padStart(7)} ms   errors ${errors}`);
}

console.log(`Seeding ${users} users, ${follows} follows each (${HEAVY} heavy users follow ${HEAVY_FOLLOWS}), ${postsEach} posts each, celebrity ${celebrity}`);
const seedStart = performance.now();
const edges: [number, number][] = [];
for (const u of normal) {
  edges.push([u, celebrity]);
  const wanted = heavy.includes(u) ? HEAVY_FOLLOWS : follows;
  const chosen = new Set<number>();
  while (chosen.size < Math.min(wanted, users - 1)) {
    const other = pick(normal);
    if (other !== u) chosen.add(other);
  }
  for (const other of chosen) edges.push([u, other]);
}
await parallel(edges.length, 64, async (i) => void (await call('POST', `/follow/${edges[i][1]}`, edges[i][0])).arrayBuffer());
await parallel(users * postsEach, 64, async (i) => void (await call('POST', '/posts', normal[i % users], { body: `post ${i}` })).arrayBuffer());
await parallel(20, 4, async (i) => void (await call('POST', '/posts', celebrity, { body: `celebrity ${i}` })).arrayBuffer());
while (((await (await fetch(`${base}/stats`)).json()) as { backlog: number }).backlog > 0) await new Promise((r) => setTimeout(r, 200));
console.log(`seeded ${edges.length} follows and ${users * postsEach + 20} posts, fan-out drained, in ${((performance.now() - seedStart) / 1000).toFixed(1)} s`);

// Warm every timeline once; the first read of a missing one rebuilds it from Postgres.
await parallel(users, 16, async (i) => void (await call('GET', '/feed', normal[i])).arrayBuffer());

// The celebrity posts about 10 times a second the whole time.
let celebrityPosts = 0;
const celebrityTimes: number[] = [];
let posting = true;
const poster = (async () => {
  while (posting) {
    const t = performance.now();
    await (await call('POST', '/posts', celebrity, { body: `live ${celebrityPosts++}` })).arrayBuffer();
    celebrityTimes.push(performance.now() - t);
    await new Promise((r) => setTimeout(r, 100));
  }
})();

console.log(`\nFeed reads, ${reads} each, 16 in parallel, while the celebrity posts (followed by all ${users} users):`);
await measure(`timeline, ${follows} follows`, light, '');
await measure(`join query, ${follows} follows`, light, '&source=db');
await measure(`timeline, ${HEAVY_FOLLOWS} follows`, heavy, '');
await measure(`join query, ${HEAVY_FOLLOWS} follows`, heavy, '&source=db');
posting = false;
await poster;
celebrityTimes.sort((a, b) => a - b);
console.log(`celebrity posted ${celebrityPosts} times, POST p50 ${percentile(celebrityTimes, 0.5).toFixed(1)} ms, p99 ${percentile(celebrityTimes, 0.99).toFixed(1)} ms`);

// Correctness: after the jobs are done, both paths return the same pages, with no post twice.
while (((await (await fetch(`${base}/stats`)).json()) as { backlog: number }).backlog > 0) await new Promise((r) => setTimeout(r, 200));
let different = 0;
let duplicates = 0;
const sample = Array.from({ length: 100 }, () => pick(normal));
for (const user of sample) {
  const seen: number[] = [];
  let cursor = '';
  for (let page = 0; page < 3; page++) {
    const a = (await (await call('GET', `/feed?limit=20${cursor}`, user)).json()) as { items: { id: number }[]; nextCursor: number | null };
    const b = (await (await call('GET', `/feed?limit=20&source=db${cursor}`, user)).json()) as { items: { id: number }[] };
    if (a.items.map((p) => p.id).join() !== b.items.map((p) => p.id).join()) different++;
    seen.push(...a.items.map((p) => p.id));
    if (a.nextCursor === null) break;
    cursor = `&cursor=${a.nextCursor}`;
  }
  if (new Set(seen).size !== seen.length) duplicates++;
}
console.log(`\n${sample.length} users, 3 pages each: ${different} pages differ between timeline and database path, ${duplicates} users with a duplicate post`);
