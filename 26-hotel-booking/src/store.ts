import { nights } from './dates.ts';
import type { Database, Query } from './pg.ts';

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hotels (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, city text NOT NULL);
  CREATE INDEX IF NOT EXISTS hotels_city ON hotels (city);
  CREATE TABLE IF NOT EXISTS room_types (
    id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    hotel_id int NOT NULL REFERENCES hotels,
    name text NOT NULL,
    guests int NOT NULL,
    rooms int NOT NULL,
    price_cents int NOT NULL
  );
  CREATE INDEX IF NOT EXISTS room_types_hotel ON room_types (hotel_id);
  -- One row per room type and night. This is the truth about what is free.
  CREATE TABLE IF NOT EXISTS nights (
    room_type_id int NOT NULL REFERENCES room_types,
    night date NOT NULL,
    rooms int NOT NULL,
    booked int NOT NULL DEFAULT 0,
    price_cents int NOT NULL,
    PRIMARY KEY (room_type_id, night),
    CHECK (booked BETWEEN 0 AND rooms) -- whatever the code does wrong, no night is sold twice
  ) WITH (fillfactor = 80); -- room for updates on the same page, so the index stays untouched
  CREATE TABLE IF NOT EXISTS bookings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- also the secret that allows to see and cancel it
    key text NOT NULL UNIQUE,
    room_type_id int NOT NULL REFERENCES room_types,
    check_in date NOT NULL,
    check_out date NOT NULL,
    rooms int NOT NULL,
    total_cents bigint NOT NULL,
    status text NOT NULL, -- held, confirmed, cancelled, expired
    held_until timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bookings_held ON bookings (held_until) WHERE status = 'held';
`;

export interface Wish {
  key: string;
  roomTypeId: number;
  from: string;
  to: string;
  rooms: number;
}
export interface Booking {
  id: string;
  roomTypeId: number;
  from: string;
  to: string;
  rooms: number;
  totalCents: number;
  status: 'held' | 'confirmed' | 'cancelled' | 'expired';
  heldUntil: Date;
}
export type HoldResult = { result: 'held' | 'known'; booking: Booking } | { result: 'full' | 'mismatch' };

const COLUMNS = `id, room_type_id, check_in::text, check_out::text, rooms, total_cents, status, held_until`;
const toBooking = (r: any): Booking => ({ id: r.id, roomTypeId: r.room_type_id, from: r.check_in, to: r.check_out, rooms: r.rooms, totalCents: Number(r.total_cents), status: r.status, heldUntil: r.held_until });
class Full extends Error {}

export function createStore(db: Database, { holdMs = 15 * 60_000 } = {}) {
  /** Locks the nights in the order of the calendar. Overlapping bookings wait for each other, but never in a circle. */
  const lockNights = (query: Query, roomTypeId: number, from: string, to: string) =>
    query('SELECT rooms - booked AS free, price_cents FROM nights WHERE room_type_id = $1 AND night >= $2 AND night < $3 ORDER BY night FOR UPDATE', [roomTypeId, from, to]);

  async function release(query: Query, id: string, status: 'cancelled' | 'expired', only: string[]) {
    // The status changes once only, so the rooms come back once only.
    const { rows } = await query(`UPDATE bookings SET status = $2 WHERE id = $1 AND status = ANY($3) RETURNING ${COLUMNS}`, [id, status, only]);
    if (!rows[0]) return null;
    const b = toBooking(rows[0]);
    await lockNights(query, b.roomTypeId, b.from, b.to);
    await query('UPDATE nights SET booked = booked - $4 WHERE room_type_id = $1 AND night >= $2 AND night < $3', [b.roomTypeId, b.from, b.to, b.rooms]);
    return b;
  }

  return {
    async addHotel(h: { name: string; city: string; roomTypes: { name: string; guests: number; rooms: number; priceCents: number }[] }) {
      return db.tx(async (query) => {
        const hotelId = (await query('INSERT INTO hotels (name, city) VALUES ($1, $2) RETURNING id', [h.name, h.city])).rows[0].id as number;
        const roomTypeIds: number[] = [];
        for (const r of h.roomTypes) {
          roomTypeIds.push((await query('INSERT INTO room_types (hotel_id, name, guests, rooms, price_cents) VALUES ($1, $2, $3, $4, $5) RETURNING id', [hotelId, r.name, r.guests, r.rooms, r.priceCents])).rows[0].id);
        }
        await query(`INSERT INTO nights SELECT id, d, rooms, 0, price_cents FROM room_types, generate_series(current_date, current_date + 400, interval '1 day') d WHERE hotel_id = $1`, [hotelId]);
        return { hotelId, roomTypeIds };
      });
    },
    /** Every day a new last night comes on sale. Fills every gap, however long the app was switched off. */
    extendCalendar: async () =>
      void (await db.query(
        `INSERT INTO nights SELECT id, d, rooms, 0, price_cents FROM room_types, generate_series(current_date, current_date + 400, interval '1 day') d ON CONFLICT DO NOTHING`,
      )),
    async setPrice(roomTypeId: number, from: string, to: string, priceCents: number) {
      return (await db.query('UPDATE nights SET price_cents = $4 WHERE room_type_id = $1 AND night >= $2 AND night < $3', [roomTypeId, from, to, priceCents])).rowCount ?? 0;
    },
    /** Free in every single night, cheapest first. */
    async search(q: { city: string; from: string; to: string; guests: number }) {
      const { rows } = await db.query(
        `SELECT h.id AS "hotelId", h.name AS hotel, t.id AS "roomTypeId", t.name AS "roomType", t.guests, n.free, n.total AS "totalCents"
         FROM hotels h JOIN room_types t ON t.hotel_id = h.id
         JOIN LATERAL (
           SELECT min(rooms - booked) AS free, sum(price_cents)::int AS total, count(*) AS nights
           FROM nights WHERE room_type_id = t.id AND night >= $2 AND night < $3
         ) n ON n.free > 0 AND n.nights = $5
         WHERE h.city = $1 AND t.guests >= $4 ORDER BY n.total, t.id LIMIT 50`,
        [q.city, q.from, q.to, q.guests, nights(q.from, q.to)],
      );
      return rows;
    },
    /** Takes all nights or none. The search may have been wrong by now, this decides. */
    async hold(w: Wish): Promise<HoldResult> {
      const known = async (): Promise<HoldResult | null> => {
        const { rows } = await db.query(`SELECT ${COLUMNS} FROM bookings WHERE key = $1`, [w.key]);
        if (!rows[0]) return null;
        const booking = toBooking(rows[0]);
        const same = booking.roomTypeId === w.roomTypeId && booking.from === w.from && booking.to === w.to && booking.rooms === w.rooms;
        return same ? { result: 'known', booking } : { result: 'mismatch' };
      };
      try {
        return await db.tx(async (query): Promise<HoldResult> => {
          const { rows } = await lockNights(query, w.roomTypeId, w.from, w.to);
          if (rows.length !== nights(w.from, w.to) || rows.some((r) => r.free < w.rooms)) throw new Full();
          const total = rows.reduce((sum, r) => sum + r.price_cents, 0) * w.rooms;
          const inserted = await query(
            `INSERT INTO bookings (key, room_type_id, check_in, check_out, rooms, total_cents, status, held_until)
             VALUES ($1, $2, $3, $4, $5, $6, 'held', now() + $7 * interval '1 ms') RETURNING ${COLUMNS}`,
            [w.key, w.roomTypeId, w.from, w.to, w.rooms, total, holdMs],
          );
          await query('UPDATE nights SET booked = booked + $4 WHERE room_type_id = $1 AND night >= $2 AND night < $3', [w.roomTypeId, w.from, w.to, w.rooms]);
          return { result: 'held', booking: toBooking(inserted.rows[0]) };
        });
      } catch (error) {
        // A repeated request may find the hotel full, because of itself.
        if (error instanceof Full) return (await known()) ?? { result: 'full' };
        if ((error as { code?: string }).code === '23505') return (await known())!;
        throw error;
      }
    },
    /** null: unknown. A hold that ran out cannot be confirmed any more, even if nobody has cleaned it up yet. */
    async confirm(id: string): Promise<Booking | null> {
      await db.query(`UPDATE bookings SET status = 'confirmed' WHERE id = $1 AND status = 'held' AND held_until > now()`, [id]);
      return this.booking(id);
    },
    async cancel(id: string): Promise<Booking | null> {
      await db.tx((query) => release(query, id, 'cancelled', ['held', 'confirmed']));
      return this.booking(id);
    },
    async booking(id: string): Promise<Booking | null> {
      const { rows } = await db.query(`SELECT ${COLUMNS} FROM bookings WHERE id = $1`, [id]);
      return rows[0] ? toBooking(rows[0]) : null;
    },
    /** Gives back rooms that nobody paid for in time. true: there may be more. */
    async expire(limit = 100) {
      const { rows } = await db.query(`SELECT id FROM bookings WHERE status = 'held' AND held_until <= now() ORDER BY held_until LIMIT $1`, [limit]);
      for (const { id } of rows) await db.tx((query) => release(query, id, 'expired', ['held']));
      return rows.length === limit;
    },
    /** Compares the counters with the bookings. Must always be 0. */
    async audit() {
      const { rows } = await db.query(
        `SELECT count(*)::int AS wrong FROM nights n LEFT JOIN (
           SELECT room_type_id, d::date AS night, sum(rooms) AS booked FROM bookings, generate_series(check_in, check_out - 1, interval '1 day') d
           WHERE status IN ('held', 'confirmed') GROUP BY 1, 2
         ) b USING (room_type_id, night) WHERE n.booked <> coalesce(b.booked, 0) OR n.booked > n.rooms`,
      );
      return rows[0].wrong as number;
    },
    ping: async () => void (await db.query('SELECT 1')),
  };
}
export type Store = ReturnType<typeof createStore>;
