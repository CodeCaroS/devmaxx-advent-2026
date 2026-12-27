import { addDays, isDay, nights } from './dates.ts';
import { createApi, HttpError, need } from './http.ts';
import type { Booking, Store } from './store.ts';

const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100 && !v.includes('\0');
function stay(from: unknown, to: unknown) {
  need(isDay(from) && isDay(to), 'from and to must be days like 2026-12-31');
  // Yesterday is allowed: somewhere on earth it still is, and the hotel lives there.
  need(from >= addDays(new Date().toISOString().slice(0, 10), -1), 'from is in the past');
  need(whole(nights(from, to), 1, 30), 'A stay has 1 to 30 nights');
  return { from, to };
}

export function createApp(store: Store) {
  const found = (booking: Booking | null) => {
    if (!booking) throw new HttpError(404, 'No such booking');
    return booking;
  };
  const uuid = '([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})';
  return createApi([
    ['GET', /^\/health$/, async () => (await store.ping(), { body: { ok: true } })],
    ['GET', /^\/search$/, async ({ query }) => {
      const city = query.get('city');
      const guests = Number(query.get('guests') ?? 2);
      need(text(city), 'city required');
      need(whole(guests, 1, 20), 'guests must be 1 to 20');
      const days = stay(query.get('from'), query.get('to'));
      return { body: { rooms: await store.search({ city, guests, ...days }) }, headers: { 'x-accel-expires': '2' } };
    }],
    ['POST', /^\/bookings$/, async ({ headers, body }) => {
      const key = headers['idempotency-key'];
      need(typeof key === 'string' && /^[\w-]{8,80}$/.test(key), 'Idempotency-Key required, 8 to 80 letters or digits');
      const { roomTypeId, from, to, rooms = 1 } = await body();
      need(whole(roomTypeId, 1, 2 ** 31 - 1) && whole(rooms, 1, 9), 'roomTypeId required, rooms 1 to 9');
      const answer = await store.hold({ key, roomTypeId, rooms, ...stay(from, to) });
      if (answer.result === 'full') throw new HttpError(409, 'No longer free for all nights');
      if (answer.result === 'mismatch') throw new HttpError(422, 'This Idempotency-Key belongs to a different booking');
      if (!('booking' in answer)) throw new Error('unreachable');
      return { status: answer.result === 'held' ? 201 : 200, body: answer.booking };
    }],
    ['GET', new RegExp(`^/bookings/${uuid}$`), async ({ params }) => ({ body: found(await store.booking(params[0])) })],
    ['POST', new RegExp(`^/bookings/${uuid}/confirm$`), async ({ params }) => {
      const booking = found(await store.confirm(params[0]));
      return { status: booking.status === 'confirmed' ? 200 : 409, body: booking };
    }],
    ['POST', new RegExp(`^/bookings/${uuid}/cancel$`), async ({ params }) => ({ body: found(await store.cancel(params[0])) })],
    ['POST', /^\/admin\/hotels$/, async ({ body }) => {
      const { name, city, roomTypes } = await body();
      need(text(name) && text(city), 'name and city required');
      need(Array.isArray(roomTypes) && roomTypes.length >= 1 && roomTypes.length <= 20, 'roomTypes: 1 to 20');
      for (const r of roomTypes) need(r && text(r.name) && whole(r.guests, 1, 20) && whole(r.rooms, 1, 5000) && whole(r.priceCents, 0, 10_000_000), 'Invalid room type');
      return { status: 201, body: await store.addHotel({ name, city, roomTypes }) };
    }],
    ['PUT', /^\/admin\/prices$/, async ({ body }) => {
      const { roomTypeId, from, to, priceCents } = await body();
      need(whole(roomTypeId, 1, 2 ** 31 - 1) && whole(priceCents, 0, 10_000_000), 'roomTypeId and priceCents required');
      need(isDay(from) && isDay(to) && whole(nights(from, to), 1, 400), 'from and to must be days');
      return { body: { nights: await store.setPrice(roomTypeId, from, to, priceCents) } };
    }],
    ['GET', /^\/admin\/audit$/, async () => ({ body: { wrongNights: await store.audit() } })],
  ]);
}
