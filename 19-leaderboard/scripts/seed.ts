// Fills the current season with players.
// Usage: docker compose --profile test run --rm test node scripts/seed.ts [players] [season days]
import { connect } from '../src/pg.ts';
import { createStore, SCHEMA } from '../src/store.ts';

const players = Number(process.argv[2] ?? 1_000_000);
const db = await connect(process.env.DATABASE_URL!, SCHEMA);
const season = await createStore(db, Number(process.argv[3] ?? 7) * 86_400).season();
for (let from = 1; from <= players; from += 50_000) {
  await db.query(`INSERT INTO scores SELECT $1, 'seed-' || n, floor(random() * 1000000)::int, now() FROM generate_series($2::int, $3::int) n ON CONFLICT DO NOTHING`, [season, from, Math.min(players, from + 49_999)]);
}
console.log(`${players} players in season ${season}`);
await db.close();
