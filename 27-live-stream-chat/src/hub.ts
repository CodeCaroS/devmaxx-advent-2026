import { loop } from './http.ts';
import { isAfter, START, type Event, type Log } from './log.ts';

export interface Viewer {
  /** Gets a finished frame. The same bytes go to everybody. */
  send(frame: Buffer): void;
}
interface Seat extends Viewer {
  /** Everything up to here was sent to this viewer. */
  position: string;
}
interface Room {
  ready: Promise<void>;
  open: boolean;
  /** The last events. Holds everything after `from`. */
  recent: Event[];
  from: string;
  position: string;
  seats: Set<Seat>;
  /** Counts joining viewers too, so the room is not closed under their feet. */
  users: number;
}
const frame = (position: string, events: Event[], extra: object = {}) => Buffer.from(JSON.stringify({ position, events, ...extra }));

/** What somebody sees who just comes in: without removed messages. */
export function visible(events: Event[], n: number) {
  const removed = new Set(events.flatMap((e) => ('removed' in e ? [e.removed] : [])));
  const shown: Event[] = [];
  for (const event of events) {
    if ('banned' in event) for (let i = shown.length - 1; i >= 0; i--) (shown[i] as { user: string }).user === event.banned && shown.splice(i, 1);
    else if ('text' in event && !removed.has(event.id)) shown.push(event);
  }
  return shown.slice(-n);
}

/** Connects the viewers of one gateway with the log. */
export function createHub(log: Log, { tickMs = 100, keep = 1000, history = 100 } = {}) {
  const rooms = new Map<string, Room>();

  function enter(name: string) {
    let room = rooms.get(name);
    if (!room) {
      const created: Room = { open: false, recent: [], from: START, position: START, seats: new Set(), users: 0, ready: Promise.resolve() };
      created.ready = log.latest(name, keep).then((events) => {
        created.recent = events;
        if (events.length === keep) created.from = events[0].id;
        created.position = events.at(-1)?.id ?? START;
        created.open = true; // from now on the reader takes care of it
        reading.kick();
      });
      created.ready.catch(() => rooms.get(name) === created && rooms.delete(name)); // the next one tries again
      rooms.set(name, (room = created));
    }
    room.users++;
    return room;
  }
  function leave(name: string, room: Room) {
    if (--room.users === 0 && rooms.get(name) === room) rooms.delete(name);
  }

  async function broadcast(room: Room, events: Event[]) {
    room.recent.push(...events);
    if (room.recent.length > keep) room.from = room.recent.splice(0, room.recent.length - keep).at(-1)!.id;
    const position = (room.position = events.at(-1)!.id);
    const bytes = frame(position, events); // written once, not once per viewer
    let n = 0;
    for (const seat of [...room.seats]) {
      if (!isAfter(position, seat.position)) continue; // came in during this round and has it already
      // Came from a gateway that was a moment ahead: knows the beginning of this bundle.
      const ahead = !isAfter(events[0].id, seat.position);
      seat.send(ahead ? frame(position, events.filter((e) => isAfter(e.id, seat.position))) : bytes);
      seat.position = position;
      if (++n % 500 === 0) await new Promise(setImmediate); // let others have a turn
    }
  }

  // One round: wait for news, send them out as one bundle per room, then a short pause in which the next bundle grows.
  const reading = loop('Reading the chat', tickMs, async () => {
    const open = new Map([...rooms].filter(([, room]) => room.open).map(([name, room]) => [name, room.position]));
    if (!open.size) return;
    const news = await log.news(open, 200);
    await Promise.all([...news].map(([name, events]) => {
      const room = rooms.get(name);
      // The room may have been closed and opened again meanwhile.
      const fresh = room?.open ? events.filter((e) => isAfter(e.id, room.position)) : [];
      return fresh.length ? broadcast(room!, fresh) : undefined;
    }));
  });

  return {
    /** With `after`, the viewer was here before and gets exactly what is missing. Returns the function to leave. */
    async join(name: string, viewer: Viewer, after: string | null, gone: () => boolean = () => false) {
      const room = enter(name);
      const seat: Seat = { position: after ?? START, send: viewer.send };
      try {
        await room.ready;
        if (after !== null && isAfter(after, room.position)) {
          // Either the gateway before was a moment ahead of us, or the log it came from no longer exists.
          const last = (await log.latest(name, 1))[0]?.id ?? START;
          if (isAfter(after, last)) after = null;
        }
        if (after === null) {
          seat.position = room.position;
          seat.send(frame(room.position, visible(room.recent, history), { fresh: true }));
        } else {
          // Complete from the start, and yet it starts after this position: the log has expired and begun again since.
          let missed = room.from === START && after !== START && room.recent.length > 0 && isAfter(room.recent[0].id, after);
          if (isAfter(room.from, after)) {
            missed = !(await log.reaches(name, after));
            while (isAfter(room.from, seat.position) && !gone()) {
              const events = await log.after(name, seat.position, 1000);
              if (!events.length) break;
              seat.position = events.at(-1)!.id;
              seat.send(frame(seat.position, events, { missed }));
              missed = false;
            }
          }
          // From here on without a pause, so nothing can slip in between.
          const events = room.recent.filter((e) => isAfter(e.id, seat.position));
          if (isAfter(room.position, seat.position)) seat.position = room.position;
          seat.send(frame(seat.position, events, { missed }));
        }
        room.seats.add(seat);
      } catch (error) {
        leave(name, room);
        throw error;
      }
      let left = false;
      return () => {
        if (left) return;
        left = true;
        room.seats.delete(seat);
        leave(name, room);
      };
    },
    rooms: () => rooms.size,
    viewers: () => [...rooms.values()].reduce((sum, room) => sum + room.seats.size, 0),
    stop: () => reading.stop(),
  };
}
export type Hub = ReturnType<typeof createHub>;
