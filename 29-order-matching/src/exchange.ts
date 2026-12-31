import { createEngine, Refused, type Command, type Event } from './engine.ts';
import { openJournal } from './journal.ts';

/** More than this waiting for the disk: better a quick no. */
const MAX_WAITING = 20_000;
export class Overloaded extends Error {}

/** The engine and its journal. An answer leaves only when the command is on disk. */
export async function openExchange(path: string, onFail?: (error: Error) => void) {
  const engine = createEngine();
  const journal = await openJournal(path, (line) => void engine.apply(JSON.parse(line)), onFail);
  const listeners = new Map<string, Set<(position: number, events: Event[]) => void>>();

  return {
    engine,
    journal,
    async run(command: Command): Promise<{ order?: number; repeated: boolean }> {
      if (journal.waiting() >= MAX_WAITING) throw new Overloaded('Too much to do');
      try {
        engine.check(command);
      } catch (error) {
        // The refusal rests on what came before, so that has to be safe too.
        await journal.settled();
        if (error instanceof Refused && error.reason === 'repeated') return { order: error.order, repeated: true };
        throw error;
      }
      // No await between check, journal and apply: the order in the file is the order in which things happened.
      const safe = journal.append(JSON.stringify(command));
      const { order, events } = engine.apply(command);
      const position = engine.count();
      await safe;
      if (events.length) for (const tell of listeners.get(events[0].symbol) ?? []) tell(position, events);
      return { order, repeated: false };
    },
    /** Looks at the current state, but shows it only once it can no longer get lost. */
    async read<T>(look: (e: typeof engine) => T): Promise<T> {
      const value = look(engine);
      await journal.settled();
      return value;
    },
    /** First the book as it is, then every change. Everybody gets the same, in the same order, at the same time. */
    async follow(symbol: string, start: (position: number, share: NonNullable<ReturnType<typeof engine.share>>) => void, tell: (position: number, events: Event[]) => void) {
      const share = engine.share(symbol, 50);
      if (!share) return null;
      const from = engine.count();
      const early: [number, Event[]][] = [];
      let listen = (position: number, events: Event[]): void => void early.push([position, events]);
      // What is in the picture already comes along once more as soon as it is safe: leave it out.
      const listener = (position: number, events: Event[]) => position > from && listen(position, events);
      let all = listeners.get(symbol);
      if (!all) listeners.set(symbol, (all = new Set()));
      all.add(listener);
      await journal.settled();
      start(from, share);
      for (const [position, events] of early) tell(position, events);
      listen = tell;
      return () => void all.delete(listener);
    },
    close: () => journal.close(),
  };
}
export type Exchange = Awaited<ReturnType<typeof openExchange>>;
