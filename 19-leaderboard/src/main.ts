import { connectBoard } from './board.ts';
import { drain, loop } from './http.ts';
import { createLeaderboard } from './leaderboard.ts';
import { MAX_SEASON_DAYS } from './order.ts';
import { connect } from './pg.ts';
import { createApp } from './server.ts';
import { createStore, SCHEMA } from './store.ts';

const env = process.env;
const days = Number(env.SEASON_DAYS ?? 7);
if (!(days > 0 && days <= MAX_SEASON_DAYS)) throw new Error(`SEASON_DAYS must be above 0 and at most ${MAX_SEASON_DAYS}`);
const db = await connect(env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/app', SCHEMA);
const board = connectBoard(env.REDIS_URL ?? 'redis://localhost:6379');
await board.ready;
const leaderboard = createLeaderboard(createStore(db, days * 86_400), board, { seasonSeconds: days * 86_400 });
const syncing = loop('Sync', 1000, () => leaderboard.tick());
const port = Number(env.PORT ?? 3000);
const server = createApp({ leaderboard, health: () => db.query('SELECT 1') }).listen(port, env.HOST ?? '127.0.0.1', () => console.log(`Leaderboard on port ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.all([drain(server, 5000), syncing.stop()]);
  board.close();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
