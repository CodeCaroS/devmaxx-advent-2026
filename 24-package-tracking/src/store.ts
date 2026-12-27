import type { Database } from './pg.ts';
import { buildView, type Scan, type Status, type View } from './view.ts';

export const SCHEMA = `
  -- Every scan, exactly as it came. Never changed, so a mistake in the rules can be repaired later.
  CREATE TABLE IF NOT EXISTS scans (
    id text PRIMARY KEY, -- given by the scanner: sending twice does no harm
    package text NOT NULL,
    status text NOT NULL,
    place text NOT NULL,
    at timestamptz NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS scans_package ON scans (package);
  -- The finished answer per package. A customer's question is a single look at one row.
  CREATE TABLE IF NOT EXISTS packages (id text PRIMARY KEY, version int NOT NULL DEFAULT 0, view jsonb);
`;

export interface NewScan {
  id: string;
  package: string;
  status: Status;
  place: string;
  at: Date;
}
export interface Tracked {
  version: number;
  view: View;
}

/** Two connection pools: a million customers refreshing must not keep the scanners from getting through. */
export function createStore(writing: Database, reading: Database) {
  return {
    /** Stores a batch completely or not at all. Returns how many scans were new. */
    add: (scans: NewScan[]) =>
      writing.tx(async (query) => {
        const ids = [...new Set(scans.map((s) => s.package))].sort();
        // Lock the packages first, always in the same order: two batches can meet, but not block each other forever.
        await query('INSERT INTO packages (id) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [ids]);
        await query('SELECT 1 FROM packages WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);
        const added = await query(
          `INSERT INTO scans (id, package, status, place, at) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::timestamptz[])
           ON CONFLICT DO NOTHING RETURNING package`,
          [scans.map((s) => s.id), scans.map((s) => s.package), scans.map((s) => s.status), scans.map((s) => s.place), scans.map((s) => s.at)],
        );
        const changed = [...new Set(added.rows.map((r) => r.package as string))];
        if (changed.length) {
          const { rows } = await query('SELECT * FROM scans WHERE package = ANY($1)', [changed]);
          const byPackage = Map.groupBy(rows, (r) => r.package as string);
          const views = changed.map((id) => JSON.stringify(buildView(byPackage.get(id)!.map((r): Scan => ({ id: r.id, status: r.status, place: r.place, at: r.at, receivedAt: r.received_at })))));
          await query('UPDATE packages p SET version = version + 1, view = n.view FROM unnest($1::text[], $2::jsonb[]) AS n (id, view) WHERE p.id = n.id', [changed, views]);
        }
        return added.rowCount ?? 0;
      }),
    async find(ids: string[]) {
      const { rows } = await reading.query('SELECT id, version, view FROM packages WHERE id = ANY($1) AND view IS NOT NULL', [ids]);
      return new Map(rows.map((r) => [r.id as string, { version: r.version, view: r.view } as Tracked]));
    },
    ping: async () => void (await writing.query('SELECT 1')),
  };
}
export type Store = ReturnType<typeof createStore>;
