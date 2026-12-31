/** One thing that happens without interruption, like one SQL statement or one request. */
export interface Step<D> {
  name: string;
  /** Only possible while this holds. */
  when?(data: D): boolean;
  /** Changes the data. Returns 'end' to stop here. */
  run(data: D): void | 'end';
}
export interface Actor<D> {
  name: string;
  steps: Step<D>[];
  /** May break down between any two steps, once in a whole run. Afterwards it starts anew or is gone. */
  crash?: 'restart' | 'gone';
  /**
   * chance: can happen but need not, like a lock running out.
   * service: does what there is to do, and it is fine if there is nothing more. Everybody else must reach the end.
   */
  kind?: 'chance' | 'service';
}
export interface Design<D> {
  /** Must survive JSON, because that is how states are copied and compared. */
  start: D;
  actors: Actor<D>[];
  /** Must never be so, not even for a moment. */
  never?(data: D): string | false;
  /** Must not be so once everything has come to rest. */
  atTheEnd?(data: D): string | false;
}
export interface Result {
  states: number;
  /** The shortest way to the mistake, or null if there is none. */
  mistake: { what: string; path: string[] } | null;
}

/**
 * Tries out every order in which the steps can happen, and a crash at every point. A test run sees one order,
 * mostly the harmless one. Works in rounds: everything after one step, after two, and so on. So the first
 * mistake found is also the shortest story about it.
 */
export function explore<D>({ start, actors, never, atTheEnd }: Design<D>, limit = 200_000): Result {
  interface State {
    data: D;
    /** Next step of each actor. */
    at: number[];
    crashed: boolean;
  }
  type Node = { key: string; before: Node | null; event: string };
  const first: State = { data: start, at: actors.map(() => 0), crashed: false };
  const seen = new Set<string>();
  let round: Node[] = [];
  const visit = (state: State, before: Node | null, event: string, into: Node[]) => {
    const key = JSON.stringify(state);
    if (seen.has(key)) return;
    if (seen.size >= limit) throw new Error(`More than ${limit} states, the design is too large to try out`);
    seen.add(key);
    into.push({ key, before, event });
  };
  const story = (what: string, node: Node): Result => {
    const path: string[] = [];
    for (let n: Node | null = node; n?.before; n = n.before) path.unshift(n.event);
    return { states: seen.size, mistake: { what, path } };
  };

  visit(first, null, '', round);
  while (round.length) {
    const following: Node[] = [];
    for (const node of round) {
      const state = JSON.parse(node.key) as State;
      const bad = never?.(state.data);
      if (bad) return story(bad, node);
      let moving = false;
      actors.forEach((actor, i) => {
        const step = actor.steps[state.at[i]];
        if (!step) return;
        const change = (): State => JSON.parse(node.key);
        if (!step.when || step.when(state.data)) {
          if (actor.kind !== 'chance') moving = true;
          const next = change();
          next.at[i] = step.run(next.data) === 'end' ? actor.steps.length : state.at[i] + 1;
          visit(next, node, `${actor.name}: ${step.name}`, following);
        }
        if (actor.crash && !state.crashed) {
          const next = change();
          next.crashed = true;
          next.at[i] = actor.crash === 'restart' ? 0 : actor.steps.length;
          visit(next, node, `${actor.name}: stürzt ab${actor.crash === 'restart' ? ' und startet neu' : ''}`, following);
        }
      });
      if (moving) continue;
      const stuck = actors.find((actor, i) => !actor.kind && state.at[i] < actor.steps.length);
      if (stuck) return story(`${stuck.name} wartet für immer auf „${stuck.steps[state.at[actors.indexOf(stuck)]].name}“`, node);
      const wrong = atTheEnd?.(state.data);
      if (wrong) return story(wrong, node);
    }
    round = following;
  }
  return { states: seen.size, mistake: null };
}
