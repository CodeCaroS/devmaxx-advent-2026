export const STATUSES = ['announced', 'picked_up', 'in_transit', 'out_for_delivery', 'failed_attempt', 'delivered', 'returned'] as const;
export type Status = (typeof STATUSES)[number];
export interface Scan {
  id: string;
  status: Status;
  place: string;
  /** When the scanner says it happened. */
  at: Date;
  /** When we heard about it. */
  receivedAt: Date;
}
export interface View {
  status: Status;
  place: string;
  at: string;
  history: { status: Status; place: string; at: string }[];
}

const DAY = 86_400_000;
/** Scanners without network send late, that is normal. A time in the future or months ago means a wrong clock. */
export function happenedAt(scan: Pick<Scan, 'at' | 'receivedAt'>) {
  const age = scan.receivedAt.getTime() - scan.at.getTime();
  return age < 0 || age > 60 * DAY ? scan.receivedAt : scan.at;
}

/** What the customer sees. Depends only on which scans exist, never on the order in which they arrived. */
export function buildView(scans: Scan[]): View {
  const steps = scans
    .map((s) => ({ id: s.id, status: s.status, place: s.place, time: happenedAt(s) }))
    // Same second: the later step of the journey counts. The id only makes the result always the same.
    .sort((a, b) => a.time.getTime() - b.time.getTime() || STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || (a.id < b.id ? -1 : 1));
  // Handed over is handed over: a truck unloaded with a wrong clock does not bring the package back on the road.
  const current = steps.findLast((s) => s.status === 'returned') ?? steps.findLast((s) => s.status === 'delivered') ?? steps.at(-1)!;
  const show = ({ status, place, time }: (typeof steps)[number]) => ({ status, place, at: time.toISOString() });
  return { ...show(current), history: steps.map(show).reverse() };
}

/** How long a page should wait before asking again. Something soon to happen is worth asking more often. */
export const askAgainSeconds = (status: Status) => (status === 'delivered' || status === 'returned' ? 0 : status === 'out_for_delivery' ? 30 : 300);
