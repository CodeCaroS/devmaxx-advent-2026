import { counterOf, Doc, type Op } from './crdt.ts';
import type { ServerMessage } from './session.ts';
import type { Store } from './store.ts';

export interface Peer {
  send(message: ServerMessage): void;
  close(reason: string): void;
}
const NAME = /^[\w-]{1,64}$/;
const SITE = /^[a-z0-9]{8,20}$/;
const SNAPSHOT_EVERY = 500;
const FAR_BEHIND = 2000;

/** Throws unless every operation is well formed, comes from its author and refers to characters that exist. */
export function checkOps(ops: unknown, site: string, doc: Doc): Op[] {
  const fail = (why: string): never => {
    throw new Error(why);
  };
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > 500) return fail('1 to 500 operations per batch');
  const own = new Set<string>();
  const known = (id: unknown) => typeof id === 'string' && (own.has(id) || doc.has(id));
  return ops.map((op): Op => {
    if (op?.t === 'd') return known(op.id) ? { t: 'd', id: op.id } : fail('Unknown character');
    if (op?.t !== 'i' || typeof op.id !== 'string' || !/^[1-9]\d{0,14}\.[a-z0-9]+$/.test(op.id)) return fail('Malformed operation');
    if (!op.id.endsWith(`.${site}`) || op.id.length !== String(counterOf(op.id)).length + 1 + site.length) return fail('Id of another author');
    // A huge counter would push every later character of everybody else out of the valid range.
    if (counterOf(op.id) > doc.clock + 1_000_000) return fail('Counter too high');
    if (op.after !== null && (!known(op.after) || counterOf(op.after) >= counterOf(op.id))) return fail('Unknown character');
    if (typeof op.ch !== 'string' || Array.from(op.ch).length !== 1) return fail('One character per insert');
    if (op.ch === '\0' || !op.ch.isWellFormed()) return fail('Not text'); // Postgres cannot store NUL or half an emoji
    own.add(op.id);
    return { t: 'i', id: op.id, after: op.after, ch: op.ch };
  });
}

/** The open documents of this instance. Everything travels through the database, also between two people on one instance. */
export function createRooms(store: Store) {
  interface Room {
    doc: Doc;
    seq: number;
    savedAt: number;
    /** Who gets updates. */
    peers: Set<Peer>;
    /** Who has asked for the document, including those still loading it. The room stays open for them. */
    users: number;
    work: Promise<void>;
    /** Rejects if the document could not be loaded. Then nobody may stay in this room: it is no longer in the list. */
    loaded: Promise<void>;
  }
  const rooms = new Map<string, Room>();

  /** One thing at a time per room, so batches go out in order. */
  function inTurn(room: Room, job: () => Promise<void>) {
    const result = room.work.then(job);
    room.work = result.catch(() => {});
    return result;
  }

  async function pull(name: string, room: Room) {
    for (;;) {
      const batches = await store.after(name, room.seq);
      if (!batches.length) break;
      for (const b of batches) b.ops.forEach((op) => room.doc.apply(op));
      room.seq = batches.at(-1)!.seq;
      for (const peer of room.peers) peer.send({ t: 'batches', batches });
    }
    if (room.seq - room.savedAt >= SNAPSHOT_EVERY) {
      await store.saveSnapshot(name, room.seq, room.doc.snapshot());
      room.savedAt = room.seq;
    }
  }

  function open(name: string) {
    let room = rooms.get(name);
    if (!room) {
      room = { doc: new Doc(), seq: 0, savedAt: 0, peers: new Set(), users: 0, work: Promise.resolve(), loaded: Promise.resolve() };
      rooms.set(name, room);
      const created = room;
      created.loaded = inTurn(created, async () => {
        const { seq, state } = await store.snapshot(name);
        created.doc = Doc.from(state);
        created.seq = created.savedAt = seq;
      });
      created.loaded.catch(() => rooms.get(name) === created && rooms.delete(name));
    }
    return room;
  }

  return {
    size: () => rooms.size,
    /** Called for every notification from the database. */
    async changed(name: string) {
      const room = rooms.get(name);
      if (room) await inTurn(room, () => pull(name, room));
    },
    /** After a lost connection to the database: notifications may be missing. */
    refreshAll: () => Promise.all([...rooms].map(([name, room]) => inTurn(room, () => pull(name, room)))),

    connect(peer: Peer) {
      let joined: { name: string; site: string; room: Room } | null = null;
      return {
        async message(text: string) {
          let m: any;
          try {
            m = JSON.parse(text);
          } catch {
            return peer.close('Not JSON');
          }
          if (m?.t === 'join' && !joined) {
            if (!NAME.test(m.doc) || !SITE.test(m.site) || !Number.isSafeInteger(m.since) || m.since < 0) return peer.close('Invalid join');
            const { doc: name, site } = m;
            const room = open(name);
            room.users++;
            joined = { name, site, room };
            await inTurn(room, async () => {
              await room.loaded;
              await pull(name, room);
              // Far behind, the whole text is less to send than everything that happened.
              if (m.since === 0 || room.seq - m.since > FAR_BEHIND) peer.send({ t: 'init', seq: room.seq, snapshot: room.doc.snapshot() });
              else {
                for (let seq = m.since; seq < room.seq; ) {
                  const batches = (await store.after(name, seq)).filter((b) => b.seq <= room.seq);
                  if (!batches.length) break;
                  peer.send({ t: 'batches', batches });
                  seq = batches.at(-1)!.seq;
                }
              }
              if (!joined) return; // left while we were loading
              room.peers.add(peer);
              peer.send({ t: 'ready' });
            });
          } else if (m?.t === 'ops' && joined) {
            const { name, site, room } = joined;
            if (!Number.isSafeInteger(m.n) || m.n < 1 || m.n > 2 ** 31 - 1) return peer.close('Invalid batch number');
            await inTurn(room, async () => {
              let ops: Op[];
              try {
                ops = checkOps(m.ops, site, room.doc);
              } catch (error) {
                peer.send({ t: 'error', error: (error as Error).message });
                return peer.close('Invalid operations');
              }
              await store.append(name, site, m.n, ops);
              // Do not wait for the notification: the author's next batch refers to these characters.
              await pull(name, room);
            });
          } else peer.close('Unexpected message');
        },
        close() {
          if (!joined) return;
          const { name, room } = joined;
          joined = null;
          room.peers.delete(peer);
          if (--room.users === 0 && rooms.get(name) === room) rooms.delete(name);
        },
      };
    },
  };
}
export type Rooms = ReturnType<typeof createRooms>;
