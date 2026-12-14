import pg from 'pg';
import { ACTIVE, OPEN, TRANSITIONS, type Action, type Status } from './state.ts';

export interface Ride {
  id: string;
  riderId: string;
  lat: number;
  lon: number;
  status: Status;
  driverId: string | null;
  offeredDriver: string | null;
  offerExpiresAt: string | null;
  cancelReason: string | null;
  createdAt: string;
}

export type Change = { ride: Ride } | 'missing' | 'conflict';

/** Everything the service needs from Postgres. Every change is one conditional statement. */
export interface Rides {
  create(id: string, riderId: string, lat: number, lon: number): Promise<Ride>;
  get(id: string): Promise<Ride | null>;
  /** Takes open rides that are due and pushes their wake time back by leaseMs (the crash safety net). */
  claimDue(limit: number, leaseMs: number): Promise<Ride[]>;
  declined(rideId: string): Promise<Set<string>>;
  busy(driverIds: string[]): Promise<Set<string>>;
  offer(rideId: string, driverId: string, offerMs: number): Promise<boolean>;
  /** Offer ran out: back to requested, the driver is not asked again. Null if there was nothing to expire. */
  expireOffer(rideId: string): Promise<string | null>;
  decline(rideId: string, driverId: string): Promise<Change>;
  accept(rideId: string, driverId: string): Promise<Change>;
  /** pickup, complete (by the assigned driver) and cancel. */
  move(rideId: string, action: 'pickup' | 'complete' | 'cancel', driverId?: string, reason?: string): Promise<Change>;
  reschedule(rideId: string, ms: number): Promise<void>;
  /** The offer a driver may answer right now. */
  offerFor(driverId: string): Promise<Ride | null>;
  doubleAssignments(): Promise<number>;
  purge(days: number): Promise<number>;
}

const COLUMNS = `id, rider_id, lat, lon, status, driver_id, offered_driver, offer_expires_at, cancel_reason, created_at`;
const toRide = (r: any): Ride => ({
  id: r.id,
  riderId: r.rider_id,
  lat: r.lat,
  lon: r.lon,
  status: r.status,
  driverId: r.driver_id,
  offeredDriver: r.offered_driver,
  offerExpiresAt: r.offer_expires_at?.toISOString() ?? null,
  cancelReason: r.cancel_reason,
  createdAt: r.created_at.toISOString(),
});
const sources = (action: Action) => TRANSITIONS[action].from;

export async function connectDatabase(url: string): Promise<Rides & { close(): Promise<void>; ping(): Promise<void> }> {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // A frozen database must not freeze requests or shutdown: give up after 2 s.
    connectionTimeoutMillis: 1000,
    query_timeout: 2000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  const one = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows[0];

  // Replicas start at once; an advisory lock makes them create the schema one after the other.
  await pool.query(`SELECT pg_advisory_xact_lock(hashtext('ride-sharing schema'));
  CREATE TABLE IF NOT EXISTS rides (
    id uuid PRIMARY KEY,
    rider_id text NOT NULL,
    lat double precision NOT NULL,
    lon double precision NOT NULL,
    status text NOT NULL CHECK (status IN ('requested','offered','accepted','picked_up','completed','cancelled')),
    offered_driver text,
    offer_expires_at timestamptz,
    driver_id text,
    wake_at timestamptz NOT NULL DEFAULT now(),
    cancel_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    accepted_at timestamptz,
    ended_at timestamptz,
    CHECK (status NOT IN ('accepted','picked_up','completed') OR driver_id IS NOT NULL)
  );
  -- The last word on assignment: a driver has at most one active ride, whatever Redis says.
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_ride_per_driver ON rides (driver_id) WHERE status IN ('accepted','picked_up');
  CREATE INDEX IF NOT EXISTS rides_due ON rides (wake_at) WHERE status IN ('requested','offered');
  CREATE INDEX IF NOT EXISTS rides_offered_to ON rides (offered_driver) WHERE status = 'offered';
  CREATE TABLE IF NOT EXISTS ride_declines (
    ride_id uuid NOT NULL REFERENCES rides (id) ON DELETE CASCADE,
    driver_id text NOT NULL,
    PRIMARY KEY (ride_id, driver_id)
  )`);

  // 0 rows changed means either no such ride or a ride in the wrong state: one lookup tells which.
  async function missingOrConflict(rideId: string): Promise<'missing' | 'conflict'> {
    return (await one('SELECT 1 AS found FROM rides WHERE id = $1', [rideId])) ? 'conflict' : 'missing';
  }

  async function get(id: string) {
    const row = await one(`SELECT ${COLUMNS} FROM rides WHERE id = $1`, [id]);
    return row ? toRide(row) : null;
  }

  return {
    async create(id, riderId, lat, lon) {
      return toRide(await one(
        `INSERT INTO rides (id, rider_id, lat, lon, status) VALUES ($1, $2, $3, $4, 'requested') RETURNING ${COLUMNS}`,
        [id, riderId, lat, lon],
      ));
    },
    get,
    async claimDue(limit, leaseMs) {
      const { rows } = await pool.query(
        `UPDATE rides SET wake_at = now() + $3 * interval '1 millisecond'
         WHERE id IN (SELECT id FROM rides WHERE status = ANY($1) AND wake_at <= now() ORDER BY wake_at LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING ${COLUMNS}`,
        [OPEN, limit, leaseMs],
      );
      return rows.map(toRide);
    },
    async declined(rideId) {
      const { rows } = await pool.query('SELECT driver_id FROM ride_declines WHERE ride_id = $1', [rideId]);
      return new Set(rows.map((r) => r.driver_id));
    },
    async busy(driverIds) {
      if (driverIds.length === 0) return new Set();
      const { rows } = await pool.query('SELECT driver_id FROM rides WHERE driver_id = ANY($1) AND status = ANY($2)', [driverIds, ACTIVE]);
      return new Set(rows.map((r) => r.driver_id));
    },
    async offer(rideId, driverId, offerMs) {
      const result = await pool.query(
        `UPDATE rides SET status = $4, offered_driver = $2, offer_expires_at = now() + $3 * interval '1 millisecond',
           wake_at = now() + $3 * interval '1 millisecond', updated_at = now()
         WHERE id = $1 AND status = ANY($5)`,
        [rideId, driverId, offerMs, TRANSITIONS.offer.to, sources('offer')],
      );
      return result.rowCount === 1;
    },
    async expireOffer(rideId) {
      // One statement: the offer is released and the driver is remembered as "do not ask again".
      const row = await one(
        `WITH old AS (SELECT id, offered_driver FROM rides WHERE id = $1 AND status = ANY($2) AND offer_expires_at <= now() FOR UPDATE),
              upd AS (UPDATE rides SET status = $3, offered_driver = NULL, offer_expires_at = NULL, wake_at = now(), updated_at = now()
                      FROM old WHERE rides.id = old.id RETURNING old.offered_driver AS driver_id),
              ins AS (INSERT INTO ride_declines (ride_id, driver_id) SELECT $1, driver_id FROM upd ON CONFLICT DO NOTHING)
         SELECT driver_id FROM upd`,
        [rideId, sources('release'), TRANSITIONS.release.to],
      );
      return row?.driver_id ?? null;
    },
    async decline(rideId, driverId) {
      const row = await one(
        `WITH old AS (SELECT id FROM rides WHERE id = $1 AND status = ANY($3) AND offered_driver = $2 FOR UPDATE),
              upd AS (UPDATE rides SET status = $4, offered_driver = NULL, offer_expires_at = NULL, wake_at = now(), updated_at = now()
                      FROM old WHERE rides.id = old.id RETURNING rides.id),
              ins AS (INSERT INTO ride_declines (ride_id, driver_id) SELECT id, $2 FROM upd ON CONFLICT DO NOTHING)
         SELECT id FROM upd`,
        [rideId, driverId, sources('release'), TRANSITIONS.release.to],
      );
      return row ? { ride: (await get(rideId))! } : missingOrConflict(rideId);
    },
    async accept(rideId, driverId) {
      try {
        // The offer must still be open in the database. The Redis claim is not looked at: it may have
        // expired or been lost, and the unique index below catches a driver who already has a ride.
        const row = await one(
          `UPDATE rides SET status = $3, driver_id = offered_driver, accepted_at = now(), updated_at = now()
           WHERE id = $1 AND status = ANY($4) AND offered_driver = $2 AND offer_expires_at > now()
           RETURNING ${COLUMNS}`,
          [rideId, driverId, TRANSITIONS.accept.to, sources('accept')],
        );
        return row ? { ride: toRide(row) } : missingOrConflict(rideId);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') return 'conflict'; // driver already has an active ride
        throw error;
      }
    },
    async move(rideId, action, driverId, reason) {
      const row = await one(
        `UPDATE rides SET status = $2, updated_at = now(),
           ended_at = CASE WHEN $2 IN ('completed','cancelled') THEN now() ELSE ended_at END,
           cancel_reason = CASE WHEN $2 = 'cancelled' THEN $5 ELSE cancel_reason END
         WHERE id = $1 AND status = ANY($3) AND ($4::text IS NULL OR driver_id = $4)
         RETURNING ${COLUMNS}`,
        [rideId, TRANSITIONS[action].to, sources(action), driverId ?? null, reason ?? null],
      );
      return row ? { ride: toRide(row) } : missingOrConflict(rideId);
    },
    async reschedule(rideId, ms) {
      await pool.query(`UPDATE rides SET wake_at = now() + $2 * interval '1 millisecond' WHERE id = $1 AND status = ANY($3)`, [rideId, ms, OPEN]);
    },
    async offerFor(driverId) {
      const row = await one(
        `SELECT ${COLUMNS} FROM rides WHERE offered_driver = $1 AND status = 'offered' AND offer_expires_at > now() LIMIT 1`,
        [driverId],
      );
      return row ? toRide(row) : null;
    },
    async doubleAssignments() {
      // Two rides of one driver whose active time overlaps. Must always be 0.
      const row = await one(
        `SELECT count(*)::int AS n FROM rides a JOIN rides b ON a.driver_id = b.driver_id AND a.id < b.id
         WHERE a.accepted_at < coalesce(b.ended_at, 'infinity') AND b.accepted_at < coalesce(a.ended_at, 'infinity')`,
        [],
      );
      return row.n;
    },
    async purge(days) {
      const result = await pool.query(
        `DELETE FROM rides WHERE status IN ('completed','cancelled') AND updated_at < now() - $1 * interval '1 day'`,
        [days],
      );
      return result.rowCount ?? 0;
    },
    async ping() {
      await pool.query('SELECT 1');
    },
    close: () => pool.end(),
  };
}
