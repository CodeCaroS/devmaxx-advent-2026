import pg from 'pg';

export type Query = (sql: string, params?: unknown[]) => Promise<pg.QueryResult<any>>;
export interface Database {
  query: Query;
  /** One transaction on one connection. An exception rolls it back. */
  tx<T>(work: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Connects and creates the schema. Replicas start at once, so an advisory lock lets them do it one after the other. */
export async function connect(url: string, schema: string, max = 10, attempts = 15): Promise<Database> {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    // A frozen database must not freeze requests or shutdown.
    connectionTimeoutMillis: 2000,
    query_timeout: 10_000,
  });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The pool does not listen while a connection is in use. Without this, losing it in a transaction would end the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  const db: Database = {
    query: (sql, params) => pool.query(sql, params),
    async tx(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await work((sql, params) => client.query(sql, params));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch((e) => (broken = e));
        throw error;
      } finally {
        client.release(broken); // a connection that cannot roll back is thrown away
      }
    },
    close: () => pool.end(),
  };
  for (let attempt = 1; ; attempt++) {
    try {
      await db.tx(async (query) => {
        await query(`SELECT pg_advisory_xact_lock(hashtext('advent schema'))`);
        await query(schema);
      });
      return db;
    } catch (error) {
      // Codes starting with 42 are mistakes in the SQL: waiting does not help.
      if (attempt >= attempts || String((error as { code?: string }).code).startsWith('42')) {
        await pool.end();
        throw error;
      }
      console.error('Database not ready:', (error as Error).message);
      await sleep(1000);
    }
  }
}
