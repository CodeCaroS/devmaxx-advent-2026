import pg from 'pg';

export type HostLease = {
  host: string; // origin, e.g. http://example.test
  owner: string;
  robotsState: 'ok' | 'allow_all' | 'unavailable' | null;
  robotsBody: string | null;
  robotsAgeMs: number | null;
  failCount: number;
};
export type UrlRow = {
  id: number;
  url: string;
  depth: number;
  redirects: number;
  attempts: number;
  etag: string | null;
  lastModified: string | null;
  contentHash: string | null;
  hasBody: boolean;
  duplicateOf: number | null;
  reason: string | null;
  size: number | null;
  intervalS: number | null;
  fetched: boolean;
};
/** What a request changed for one URL. Every column is given, so one statement writes it. */
export type UrlUpdate = {
  state: 'queued' | 'failed' | 'blocked' | 'skipped' | 'redirected';
  status: number | null;
  etag: string | null;
  lastModified: string | null;
  contentHash: string | null;
  duplicateOf: number | null;
  size: number | null;
  hasBody: boolean;
  intervalS: number | null;
  attempts: number;
  fetched: boolean; // a page was actually received (200 or 304)
  changed: boolean;
  reason: string | null;
  retryInS: number; // when state is queued: seconds until the URL is due again
};
export type HostUpdate = { delayMs: number; failCount: number; requests: number };
export type Candidate = { url: string; origin: string; depth: number; redirects: number };

export interface Frontier {
  claim(owner: string): Promise<HostLease | null>;
  nextUrl(lease: HostLease): Promise<UrlRow | null>;
  findDuplicate(hash: string, exceptId: number): Promise<number | null>;
  enqueue(candidates: Candidate[]): Promise<number>;
  saveRobots(lease: HostLease, robots: { state: string; body: string | null }, host: HostUpdate): Promise<boolean>;
  finish(lease: HostLease, urlId: number, update: UrlUpdate, host: HostUpdate): Promise<boolean>;
  release(lease: HostLease, host: HostUpdate): Promise<boolean>;
}

export type FrontierOptions = { leaseS: number; pageBudget: number };

export async function connectFrontier(databaseUrl: string, o: FrontierOptions) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 2000, query_timeout: 5000 });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The pool does not listen while a connection is in use. Without this, losing it in a transaction would end the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  // Several workers start at once; the advisory lock lets them create the tables one after the other.
  await pool.query(`SELECT pg_advisory_xact_lock(hashtext('crawler schema'));
  CREATE TABLE IF NOT EXISTS hosts (
    host text PRIMARY KEY,
    next_allowed_at timestamptz NOT NULL DEFAULT now(),
    lease_owner text,
    lease_until timestamptz,
    robots_state text,
    robots_body text,
    robots_fetched_at timestamptz,
    fail_count int NOT NULL DEFAULT 0,
    requests bigint NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS urls (
    id bigserial PRIMARY KEY,
    url text NOT NULL,
    host text NOT NULL,
    depth int NOT NULL,
    redirects int NOT NULL DEFAULT 0,
    state text NOT NULL DEFAULT 'queued',
    next_fetch_at timestamptz NOT NULL DEFAULT now(),
    attempts int NOT NULL DEFAULT 0,
    http_status int,
    etag text,
    last_modified text,
    content_hash text,
    duplicate_of bigint,
    size int,
    has_body boolean NOT NULL DEFAULT false,
    interval_s int,
    fetched_at timestamptz,
    changed_at timestamptz,
    reason text
  );
  CREATE UNIQUE INDEX IF NOT EXISTS urls_url ON urls (url);
  CREATE INDEX IF NOT EXISTS urls_host ON urls (host);
  CREATE INDEX IF NOT EXISTS urls_due ON urls (host, next_fetch_at) WHERE state = 'queued';
  CREATE INDEX IF NOT EXISTS urls_hash ON urls (content_hash) WHERE content_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS urls_fetched ON urls (fetched_at) WHERE fetched_at IS NOT NULL`);

  // Gives the host back and sets when it may be asked again. The owner check makes a worker whose
  // lease ran out (and was taken over) unable to overwrite the new owner's state.
  const releaseSql = (extra: string) => `UPDATE hosts SET lease_owner = NULL, lease_until = NULL, ${extra}
    next_allowed_at = now() + make_interval(secs => $3::float8 / 1000), fail_count = $4, requests = requests + $5
    WHERE host = $1 AND lease_owner = $2`;
  const releaseArgs = (lease: HostLease, h: HostUpdate) => [lease.host, lease.owner, h.delayMs, h.failCount, h.requests];

  const frontier: Frontier & { pool: pg.Pool; close(): Promise<void>; stats(): Promise<unknown>; hosts(limit: number, host?: string): Promise<unknown[]> } = {
    pool,

    async claim(owner) {
      // One host per claim. SKIP LOCKED lets parallel workers pass each other without waiting; the
      // lease is written in the same statement. A host is due when its delay is over, nobody holds
      // a valid lease and at least one of its URLs is due.
      const { rows } = await pool.query(
        `UPDATE hosts SET lease_owner = $1, lease_until = now() + make_interval(secs => $2::float8)
         WHERE host = (
           SELECT h.host FROM hosts h
           WHERE h.next_allowed_at <= now() AND (h.lease_until IS NULL OR h.lease_until < now())
             AND EXISTS (SELECT 1 FROM urls u WHERE u.host = h.host AND u.state = 'queued' AND u.next_fetch_at <= now())
           ORDER BY h.next_allowed_at LIMIT 1 FOR UPDATE OF h SKIP LOCKED)
         RETURNING host, robots_state, robots_body, fail_count,
           extract(epoch FROM now() - robots_fetched_at) * 1000 AS robots_age_ms`,
        [owner, o.leaseS],
      );
      const r = rows[0];
      return r ? { host: r.host, owner, robotsState: r.robots_state, robotsBody: r.robots_body, robotsAgeMs: r.robots_age_ms === null ? null : Number(r.robots_age_ms), failCount: r.fail_count } : null;
    },

    async nextUrl(lease) {
      const { rows } = await pool.query(
        `SELECT id, url, depth, redirects, attempts, etag, last_modified, content_hash, has_body, duplicate_of, reason, size, interval_s, fetched_at IS NOT NULL AS fetched
         FROM urls WHERE host = $1 AND state = 'queued' AND next_fetch_at <= now()
         ORDER BY fetched_at IS NOT NULL, depth, id LIMIT 1`,
        [lease.host],
      );
      const r = rows[0];
      return r ? { id: Number(r.id), url: r.url, depth: r.depth, redirects: r.redirects, attempts: r.attempts, etag: r.etag, lastModified: r.last_modified, contentHash: r.content_hash, hasBody: r.has_body, duplicateOf: r.duplicate_of === null ? null : Number(r.duplicate_of), reason: r.reason, size: r.size, intervalS: r.interval_s, fetched: r.fetched } : null;
    },

    /** Only pages whose body is stored: a noindex page with the same content must not swallow this one. */
    async findDuplicate(hash, exceptId) {
      const { rows } = await pool.query('SELECT id FROM urls WHERE content_hash = $1 AND id <> $2 AND duplicate_of IS NULL AND has_body ORDER BY id LIMIT 1', [hash, exceptId]);
      return rows[0] ? Number(rows[0].id) : null;
    },

    /** Known URLs are skipped (unique index); per host at most pageBudget URLs are known. The budget is soft: parallel workers may overshoot by a few. */
    async enqueue(candidates) {
      if (!candidates.length) return 0;
      const origins = [...new Set(candidates.map((c) => c.origin))].sort(); // same order everywhere, no deadlocks
      await pool.query('INSERT INTO hosts (host) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [origins]);
      const { rowCount } = await pool.query(
        `WITH fresh AS (
           SELECT DISTINCT ON (c.url) c.url, c.host, c.depth, c.redirects
           FROM unnest($1::text[], $2::text[], $3::int[], $4::int[]) AS c(url, host, depth, redirects)
           WHERE NOT EXISTS (SELECT 1 FROM urls x WHERE x.url = c.url)
           ORDER BY c.url, c.depth
         ), ranked AS (
           SELECT f.*, row_number() OVER (PARTITION BY f.host ORDER BY f.depth, f.url) AS rn FROM fresh f
         )
         INSERT INTO urls (url, host, depth, redirects)
         SELECT r.url, r.host, r.depth, r.redirects FROM ranked r
         WHERE r.rn <= $5 - (SELECT count(*) FROM urls x WHERE x.host = r.host)
         ON CONFLICT (url) DO NOTHING`,
        [candidates.map((c) => c.url), candidates.map((c) => c.origin), candidates.map((c) => c.depth), candidates.map((c) => c.redirects), o.pageBudget],
      );
      return rowCount ?? 0;
    },

    async saveRobots(lease, robots, host) {
      const { rowCount } = await pool.query(releaseSql('robots_state = $6, robots_body = $7, robots_fetched_at = now(),'), [...releaseArgs(lease, host), robots.state, robots.body]);
      return rowCount === 1;
    },

    async release(lease, host) {
      const { rowCount } = await pool.query(releaseSql(''), releaseArgs(lease, host));
      return rowCount === 1;
    },

    async finish(lease, urlId, u, host) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const owned = await client.query(releaseSql(''), releaseArgs(lease, host));
        if (owned.rowCount !== 1) {
          await client.query('ROLLBACK'); // the lease ran out and another worker has the host: drop this result
          return false;
        }
        await client.query(
          `UPDATE urls SET state = $2, http_status = $3, etag = $4, last_modified = $5, content_hash = $6, duplicate_of = $7,
             size = $8, has_body = $9, interval_s = $10, attempts = $11, reason = $12,
             fetched_at = CASE WHEN $13 THEN now() ELSE fetched_at END,
             changed_at = CASE WHEN $14 THEN now() ELSE changed_at END,
             next_fetch_at = now() + make_interval(secs => $15::float8)
           WHERE id = $1`,
          [urlId, u.state, u.status, u.etag, u.lastModified, u.contentHash, u.duplicateOf, u.size, u.hasBody, u.intervalS, u.attempts, u.reason, u.fetched, u.changed, u.retryInS],
        );
        await client.query('COMMIT');
        return true;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async stats() {
      const { rows } = await pool.query(`SELECT
        (SELECT count(*) FROM urls u WHERE u.state = 'queued' AND u.fetched_at IS NULL AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.host = u.host AND h.robots_state = 'unavailable')) AS queued_new,
        (SELECT count(*) FROM urls u WHERE u.state = 'queued' AND EXISTS (SELECT 1 FROM hosts h WHERE h.host = u.host AND h.robots_state = 'unavailable')) AS queued_robots_wait,
        (SELECT count(*) FROM urls WHERE state = 'queued' AND fetched_at IS NOT NULL) AS queued_recrawl,
        (SELECT count(*) FROM urls WHERE fetched_at IS NOT NULL) AS pages_fetched,
        (SELECT count(*) FROM urls WHERE fetched_at > now() - interval '10 seconds') AS fetched_last_10s,
        (SELECT count(*) FROM urls WHERE http_status = 304) AS not_modified,
        (SELECT count(*) FROM urls WHERE has_body) AS bodies_stored,
        (SELECT count(*) FROM urls WHERE duplicate_of IS NOT NULL) AS duplicates,
        (SELECT coalesce(sum(requests), 0) FROM hosts) AS requests,
        (SELECT count(*) FROM hosts) AS hosts,
        (SELECT count(*) FROM hosts WHERE lease_until > now()) AS hosts_busy,
        (SELECT count(*) FROM hosts WHERE next_allowed_at > now() + interval '2 seconds' AND fail_count > 0) AS hosts_backing_off,
        (SELECT coalesce(jsonb_object_agg(state, n), '{}') FROM (SELECT state, count(*) n FROM urls GROUP BY state) s) AS by_state`);
      const r = rows[0];
      return {
        pagesPerSecond: Number(r.fetched_last_10s) / 10,
        // robotsUnavailable: URLs held back because robots.txt could not be read (5xx, unreachable, blocked address)
        queue: { new: Number(r.queued_new), recrawl: Number(r.queued_recrawl), robotsUnavailable: Number(r.queued_robots_wait) },
        pagesFetched: Number(r.pages_fetched),
        notModified: Number(r.not_modified),
        bodiesStored: Number(r.bodies_stored),
        duplicates: Number(r.duplicates),
        requests: Number(r.requests),
        hosts: { total: Number(r.hosts), busy: Number(r.hosts_busy), backingOff: Number(r.hosts_backing_off) },
        urlsByState: r.by_state,
      };
    },

    async hosts(limit, host) {
      const { rows } = await pool.query(
        `SELECT h.host, h.robots_state, h.fail_count, h.requests, h.lease_until > now() AS busy,
           greatest(0, extract(epoch FROM h.next_allowed_at - now())) AS wait_s,
           (SELECT count(*) FROM urls u WHERE u.host = h.host) AS known,
           (SELECT count(*) FROM urls u WHERE u.host = h.host AND u.state = 'queued') AS queued,
           (SELECT count(*) FROM urls u WHERE u.host = h.host AND u.fetched_at IS NOT NULL) AS fetched
         FROM hosts h WHERE $2::text IS NULL OR h.host = $2 ORDER BY h.requests DESC, h.host LIMIT $1`,
        [limit, host ?? null],
      );
      return rows.map((r) => ({ host: r.host, robots: r.robots_state, failures: r.fail_count, requests: Number(r.requests), busy: r.busy ?? false, waitSeconds: Number(Number(r.wait_s).toFixed(1)), known: Number(r.known), queued: Number(r.queued), fetched: Number(r.fetched) }));
    },

    close: () => pool.end(),
  };
  return frontier;
}
