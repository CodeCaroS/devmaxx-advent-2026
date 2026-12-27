import { decide, type Lease, type Region, type Role } from './decide.ts';
import type { Pools } from './pools.ts';

/** Runs in every region: watches the lease, renews it, and takes over when the other region is gone. */
export function createRegion(region: Region, pools: Pools, leaseMs: number, log: (text: string) => void = console.log) {
  const other: Region = region === 'eu' ? 'us' : 'eu';
  /** Until when this process may trust what it knows, by its own steady clock. */
  let view = { holder: null as Region | null, epoch: 0, writableUntil: -Infinity };

  async function readLease(): Promise<Lease> {
    const { rows } = await pools.witness.query(`SELECT holder, epoch, wanted, (extract(epoch FROM until - now()) * 1000)::float8 AS "remainingMs" FROM lease`);
    return rows[0];
  }
  async function role(): Promise<Role> {
    return pools[region].query('SELECT pg_is_in_recovery() AS copy').then((r) => (r.rows[0].copy ? 'copy' : 'primary'), () => 'down');
  }
  async function lagBytes() {
    const [mine, theirs] = await Promise.all([
      pools[region].query('SELECT pg_last_wal_replay_lsn()::text AS lsn'),
      pools[other].query('SELECT pg_current_wal_flush_lsn()::text AS lsn'),
    ]);
    const { rows } = await pools.witness.query('SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::float8 AS lag', [theirs.rows[0].lsn, mine.rows[0].lsn]);
    return rows[0].lag as number;
  }

  return {
    async tick() {
      const asked = performance.now(); // before the question: a slow answer shortens our time, never lengthens it
      const [lease, mine] = await Promise.all([readLease(), role()]);
      view = { holder: lease.holder, epoch: lease.epoch, writableUntil: lease.wanted ? -Infinity : asked + lease.remainingMs };
      const handover = lease.holder !== region && lease.wanted === region && lease.remainingMs <= 0;
      const caughtUp = handover ? await lagBytes().then((lag) => lag <= 0, () => false) : false;

      const action = decide(region, lease, mine, () => caughtUp);
      if (action === 'renew') {
        const { rowCount } = await pools.witness.query(
          `UPDATE lease SET until = now() + $3 * interval '1 millisecond' WHERE holder = $1 AND epoch = $2 AND wanted IS NULL`,
          [region, lease.epoch, leaseMs],
        );
        if (rowCount) view.writableUntil = asked + leaseMs;
      } else if (action === 'cancel') {
        // In one step: a new lease without the wish. If the other region was faster, the epoch no longer fits.
        const { rowCount } = await pools.witness.query(
          `UPDATE lease SET wanted = NULL, until = now() + $3 * interval '1 millisecond' WHERE holder = $1 AND epoch = $2`,
          [region, lease.epoch, leaseMs],
        );
        if (rowCount) {
          view.writableUntil = asked + leaseMs;
          log(`Handover called off, region ${region} stays in charge`);
        }
      } else if (action === 'take') {
        // The conditions again, inside the witness: only one region can win, and only a lease that has run out.
        const { rowCount } = await pools.witness.query(
          `UPDATE lease SET holder = $1, epoch = epoch + 1, until = now() + $3 * interval '1 millisecond', wanted = NULL WHERE epoch = $2 AND until < now()`,
          [region, lease.epoch, leaseMs],
        );
        if (rowCount) log(`Region ${region} takes over, epoch ${lease.epoch + 1}`);
        return true; // promote at once
      } else if (action === 'promote') {
        await pools[region].query('SELECT pg_promote(true, 5)');
        log(`Database ${region} is the primary now`);
        return true;
      }
      return false;
    },

    /** Which database takes writes right now, or null if this process cannot be sure. */
    writer: () => (view.holder && performance.now() < view.writableUntil ? { region: view.holder, epoch: view.epoch } : null),
    lagBytes,
    role,
    readLease,
  };
}
export type RegionControl = ReturnType<typeof createRegion>;
