import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from './http.ts';
import { entriesFor } from './ledger.ts';
import type { Database } from './pg.ts';

export type Kind = 'charge' | 'refund';
export interface Operation {
  id: string;
  kind: Kind;
  chargeId: string | null;
  orderId: string;
  amountCents: number;
  status: 'processing' | 'succeeded' | 'failed';
  failure: string | null;
}

export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS operations (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('charge','refund')),
    charge_id uuid REFERENCES operations (id),
    order_id text NOT NULL,
    idem_key text NOT NULL UNIQUE,
    request_hash text NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','succeeded','failed')),
    failure text,
    provider_ref text,
    check_at timestamptz NOT NULL,
    checks int NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((kind = 'refund') = (charge_id IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS operations_open ON operations (check_at) WHERE status = 'processing';
  CREATE INDEX IF NOT EXISTS operations_refunds ON operations (charge_id) WHERE kind = 'refund';
  -- One order can be paid once, even if a client makes up a new key for its second try.
  CREATE UNIQUE INDEX IF NOT EXISTS one_charge_per_order ON operations (order_id) WHERE kind = 'charge' AND status <> 'failed';

  CREATE TABLE IF NOT EXISTS ledger_entries (
    operation_id uuid NOT NULL REFERENCES operations (id),
    account text NOT NULL,
    cents bigint NOT NULL CHECK (cents <> 0),
    booked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (operation_id, account)
  );
  -- The database refuses a booking that does not add up to zero, and any change to an old one.
  CREATE OR REPLACE FUNCTION ledger_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF (SELECT sum(cents) FROM ledger_entries WHERE operation_id = NEW.operation_id) <> 0 THEN
      RAISE EXCEPTION 'Booking % does not add up to zero', NEW.operation_id;
    END IF;
    RETURN NULL;
  END $$;
  CREATE OR REPLACE FUNCTION ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'The ledger is append-only';
  END $$;
  CREATE OR REPLACE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'ledger_balanced' AND tgrelid = 'ledger_entries'::regclass) THEN
      CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_balanced();
    END IF;
  END $$;
`;

const toOperation = (r: any): Operation => ({
  id: r.id,
  kind: r.kind,
  chargeId: r.charge_id,
  orderId: r.order_id,
  amountCents: Number(r.amount_cents),
  status: r.status,
  failure: r.failure,
});

export function createStore(db: Database, leaseMs: number) {
  const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

  /** The operation that already used this key. The same key for something else is a bug in the client: say so. */
  async function replay(idemKey: string, requestHash: string) {
    const row = (await db.query('SELECT * FROM operations WHERE idem_key = $1', [idemKey])).rows[0];
    if (row && row.request_hash !== requestHash) throw new HttpError(422, 'Idempotency-Key was used for a different request');
    return row ? { operation: toOperation(row), created: false } : null;
  }
  const isDuplicate = (error: unknown) => (error as { code?: string }).code === '23505';

  return {
    async get(id: string) {
      const row = (await db.query('SELECT * FROM operations WHERE id = $1', [id])).rows[0];
      return row ? toOperation(row) : null;
    },

    /** Written before the provider is asked, so a crash at any later point leaves a trace that recovery finds. */
    async beginCharge(idemKey: string, orderId: string, amountCents: number) {
      const requestHash = hash('charge', orderId, amountCents);
      try {
        const { rows } = await db.query(
          `INSERT INTO operations (id, kind, order_id, idem_key, request_hash, amount_cents, check_at)
           VALUES ($1, 'charge', $2, $3, $4, $5, now() + $6 * interval '1 millisecond') RETURNING *`,
          [randomUUID(), orderId, idemKey, requestHash, amountCents, leaseMs],
        );
        return { operation: toOperation(rows[0]), created: true };
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        const known = await replay(idemKey, requestHash);
        if (known) return known;
        throw new HttpError(409, 'This order is already paid or being paid');
      }
    },

    async beginRefund(idemKey: string, chargeId: string, amountCents: number) {
      const requestHash = hash('refund', chargeId, amountCents);
      const known = await replay(idemKey, requestHash);
      if (known) return known;
      try {
        return await db.tx(async (query) => {
          // The row lock makes parallel refunds of one payment queue up, so together they never exceed it.
          const charge = (await query(`SELECT * FROM operations WHERE id = $1 AND kind = 'charge' FOR UPDATE`, [chargeId])).rows[0];
          if (!charge) throw new HttpError(404, 'No such payment');
          if (charge.status !== 'succeeded') throw new HttpError(409, 'Only a successful payment can be refunded');
          const { rows } = await query(`SELECT coalesce(sum(amount_cents), 0) AS cents FROM operations WHERE charge_id = $1 AND status <> 'failed'`, [chargeId]);
          if (Number(rows[0].cents) + amountCents > Number(charge.amount_cents)) throw new HttpError(409, 'More than what is left of this payment');
          const inserted = await query(
            `INSERT INTO operations (id, kind, charge_id, order_id, idem_key, request_hash, amount_cents, check_at)
             VALUES ($1, 'refund', $2, $3, $4, $5, $6, now() + $7 * interval '1 millisecond') RETURNING *`,
            [randomUUID(), chargeId, charge.order_id, idemKey, requestHash, amountCents, leaseMs],
          );
          return { operation: toOperation(inserted.rows[0]), created: true };
        });
      } catch (error) {
        const raced = isDuplicate(error) && (await replay(idemKey, requestHash));
        if (raced) return raced;
        throw error;
      }
    },

    /** Final result, from whoever learns it first: the request, recovery or a webhook. All later calls change nothing. */
    async settle(id: string, result: { ok: true; ref: string } | { ok: false; reason: string }) {
      return db.tx(async (query) => {
        const { rows } = await query(
          `UPDATE operations SET status = $2, provider_ref = $3, failure = $4 WHERE id = $1 AND status = 'processing' RETURNING *`,
          [id, result.ok ? 'succeeded' : 'failed', result.ok ? result.ref : null, result.ok ? null : result.reason],
        );
        if (!rows[0]) return false;
        if (result.ok) {
          const entries = entriesFor(rows[0].kind, Number(rows[0].amount_cents));
          await query(
            'INSERT INTO ledger_entries (operation_id, account, cents) SELECT $1, * FROM unnest($2::text[], $3::bigint[])',
            [id, entries.map((e) => e.account), entries.map((e) => e.cents)],
          );
        }
        return true;
      });
    },

    /** Operations without a result whose time is up. The next check moves away exponentially, up to 5 minutes. */
    async claimOpen(limit: number) {
      const { rows } = await db.query(
        `UPDATE operations SET checks = checks + 1, check_at = now() + least(300000, $2 * power(2, least(checks, 20))) * interval '1 millisecond'
         WHERE id IN (SELECT id FROM operations WHERE status = 'processing' AND check_at <= now() ORDER BY check_at LIMIT $1 FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [limit, leaseMs],
      );
      return rows.map(toOperation);
    },

    async audit() {
      const { rows } = await db.query(`SELECT
        (SELECT count(*)::int FROM operations WHERE status = 'processing') AS open,
        (SELECT count(*)::int FROM operations WHERE status = 'succeeded' AND kind = 'charge') AS charges,
        (SELECT count(*)::int FROM operations WHERE status = 'succeeded' AND kind = 'refund') AS refunds,
        (SELECT coalesce(sum(cents), 0) FROM ledger_entries) AS sum,
        (SELECT count(*)::int FROM operations o WHERE status = 'succeeded' AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE operation_id = o.id)) AS unbooked,
        (SELECT coalesce(json_object_agg(account, cents), '{}') FROM (SELECT account, sum(cents) AS cents FROM ledger_entries GROUP BY account) a) AS accounts`);
      return { ...rows[0], sum: Number(rows[0].sum) } as { open: number; charges: number; refunds: number; sum: number; unbooked: number; accounts: Record<string, number> };
    },
  };
}
export type Store = ReturnType<typeof createStore>;
