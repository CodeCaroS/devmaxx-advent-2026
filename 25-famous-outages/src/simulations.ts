import { changeSafely, checkBackups, checkRemoval, createBudget, createReconciler, mayTakeOver, Refused, rollOut } from './guards.ts';
import { matchesGreedily } from './regex.ts';

/** Small models of the seven outages, not reconstructions. All numbers in here are made up to show the mechanism. */
export interface Outage {
  id: string;
  name: string;
  unit: string;
  /** Size of the damage, with or without the protection. */
  run(guarded: boolean): number;
}

export const outages: Outage[] = [
  {
    id: 'cloudflare-2019',
    name: 'Cloudflare, 2 July 2019',
    unit: 'steps to check one request of 5,000 characters',
    run(guarded) {
      let steps = 0;
      const budget = guarded ? createBudget(10_000) : () => {};
      try {
        matchesGreedily('x'.repeat(5000), () => (budget(), steps++));
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
      return steps;
    },
  },
  {
    id: 'crowdstrike-2024',
    name: 'CrowdStrike, 19 July 2024',
    unit: 'of 10,000 computers crashed',
    run(guarded) {
      const computers = Array.from({ length: 10_000 }, () => ({ crashed: false }));
      const update = ['a', 'b']; // the driver reads a third field that is not there
      const install = (c: { crashed: boolean }) => void (c.crashed = update[2] === undefined);
      rollOut(computers, guarded ? [0.001, 0.01, 0.1, 1] : [1], install, (c) => !c.crashed);
      return computers.filter((c) => c.crashed).length;
    },
  },
  {
    id: 's3-2017',
    name: 'Amazon S3, 28 February 2017',
    unit: 'minutes until everything runs again',
    run(guarded) {
      const [minimum, minutesPerFullStart] = [600, 240];
      let running = 1000;
      const remove = 700; // meant was 7
      try {
        if (guarded) checkRemoval({ running, remove, minimum, maxShare: 0.05 });
        running -= remove;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
      // Below the minimum, the whole subsystem has to start from scratch.
      return running < minimum ? minutesPerFullStart : 0;
    },
  },
  {
    id: 'gitlab-2017',
    name: 'GitLab, 31 January 2017',
    unit: 'hours of data lost',
    run(guarded) {
      let toolWorks = true;
      let lastGoodRestore: number | null = 0;
      let newest = 0; // what a real restore would bring back
      const accident = 1000;
      for (let hour = 24; hour <= accident; hour += 24) {
        if (hour === 480) toolWorks = false; // wrong version of the backup tool from now on, and the mails about it bounce
        if (toolWorks) newest = lastGoodRestore = hour;
        if (guarded && checkBackups({ now: hour, lastGoodRestore, maxAgeHours: 36 })) toolWorks = true; // somebody is woken up and repairs it
      }
      return accident - newest;
    },
  },
  {
    id: 'github-2018',
    name: 'GitHub, 21 October 2018',
    unit: 'writes that exist on one side only',
    run(guarded) {
      const east = { region: 'east', written: 0 };
      const west = { region: 'west', written: 0 };
      const only = { east: 0, west: 0 };
      let primary = east;
      let connected = true;
      for (let tenth = 0; tenth < 1200; tenth++) {
        if (tenth === 300) connected = false;
        if (tenth === 400 && (!guarded || mayTakeOver(east, west))) primary = west;
        if (tenth === 730) connected = true; // 43 seconds later
        const accepted = primary === west || connected; // clients cannot reach the east while the line is down
        if (accepted) primary.written++;
        if (tenth === 299) {
          west.written = east.written - 5; // the last half second was still on its way
          only.east = 5;
        }
        if (primary === west) only.west++;
      }
      // Both sides have something the other lacks: no way back without sorting it out by hand.
      // If only one side has more, the other simply catches up.
      return only.west > 0 ? only.east + only.west : 0;
    },
  },
  {
    id: 'facebook-2021',
    name: 'Facebook, 4 October 2021',
    unit: 'minutes offline',
    run(guarded) {
      const [minutesUntilRevert, minutesUntilSomebodyIsThere] = [5, 360];
      let backboneUp = true;
      const change = {
        check: (): boolean => {
          throw new Error('Bug in the check');
        },
        apply: () => void (backboneUp = false),
        revert: () => void (backboneUp = true),
        reachable: () => backboneUp,
      };
      if (guarded) return changeSafely(change) === 'reverted' ? minutesUntilRevert : backboneUp ? 0 : minutesUntilSomebodyIsThere;
      try {
        if (!change.check()) return 0;
      } catch {} // "the check found nothing"
      change.apply();
      // The tools for the repair need the same network.
      return change.reachable() ? 0 : minutesUntilSomebodyIsThere;
    },
  },
  {
    id: 'knight-2012',
    name: 'Knight Capital, 1 August 2012',
    unit: 'shares sent although nobody ordered them',
    run(guarded) {
      const ordered = 1000;
      const release = guarded ? createReconciler(ordered) : () => {};
      let sent = 0;
      try {
        // The old function never learns that the order is filled, so it sends on and on.
        for (let round = 0; round < 45 * 60; round++) {
          release(100);
          sent += 100;
        }
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
      }
      return sent - ordered;
    },
  },
];
