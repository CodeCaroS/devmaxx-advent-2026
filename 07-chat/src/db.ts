import pg from 'pg';
import { ChatError, type Message, type Store } from './chat.ts';

const toMessage = (row: any): Message => ({
  conv: row.conversation_id,
  seq: Number(row.seq),
  id: row.client_id,
  from: row.sender,
  body: row.body,
  ts: row.created_at.getTime(),
});

export async function connectDatabase(url: string): Promise<Store & { close(): Promise<void> }> {
  const pool = new pg.Pool({ connectionString: url, max: 20, connectionTimeoutMillis: 3000, query_timeout: 3000 });
  pool.on('error', (error) => console.error('Database connection lost:', error.message));
  // The pool does not listen while a connection is in use. Without this, losing it in a transaction would end the process.
  pool.on('connect', (client) => client.on('error', () => {}));
  // Replicas start together; the advisory lock makes them create the tables one after the other.
  await pool.query(`SELECT pg_advisory_xact_lock(hashtext('chat schema'));
  CREATE TABLE IF NOT EXISTS conversations (
    id text PRIMARY KEY,
    last_seq bigint NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS members (
    conversation_id text NOT NULL REFERENCES conversations (id),
    user_id text NOT NULL,
    delivered_seq bigint NOT NULL DEFAULT 0,
    read_seq bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    conversation_id text NOT NULL REFERENCES conversations (id),
    seq bigint NOT NULL,
    sender text NOT NULL,
    client_id text NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, seq),
    UNIQUE (conversation_id, sender, client_id)
  )`);

  return {
    async send(conv, user, id, body) {
      // One statement, one round trip: the row lock is held only while it runs. UPDATE takes the lock on the
      // conversation row, so seq follows commit order and a reader never sees seq 5 while seq 4 is uncommitted;
      // a database sequence cannot promise that. Not a member: no rows come back.
      const text = `WITH ok AS (SELECT 1 FROM members WHERE conversation_id = $1 AND user_id = $2),
           dup AS (SELECT * FROM messages WHERE conversation_id = $1 AND sender = $2 AND client_id = $3),
           bump AS (UPDATE conversations SET last_seq = last_seq + 1
                    WHERE id = $1 AND EXISTS (SELECT 1 FROM ok) AND NOT EXISTS (SELECT 1 FROM dup) RETURNING last_seq),
           ins AS (INSERT INTO messages (conversation_id, seq, sender, client_id, body)
                   SELECT $1, last_seq, $2, $3, $4 FROM bump RETURNING *)
         SELECT *, false AS duplicate FROM ins UNION ALL SELECT *, true AS duplicate FROM dup`;
      let row;
      try {
        row = (await pool.query(text, [conv, user, id, body])).rows[0];
      } catch (error) {
        if ((error as { code?: string }).code !== '23505') throw error;
        // Two resends of one id ran in parallel and the other committed first. The statement rolled back as a
        // whole (no seq was used up); what is stored is the answer.
        row = { ...(await pool.query('SELECT * FROM messages WHERE conversation_id = $1 AND sender = $2 AND client_id = $3', [conv, user, id])).rows[0], duplicate: true };
      }
      if (!row) throw new ChatError('forbidden');
      if (row.duplicate && row.body !== body) throw new ChatError('conflict');
      return { message: toMessage(row), duplicate: row.duplicate };
    },
    async fetchAfter(conv, after, limit) {
      const { rows } = await pool.query('SELECT * FROM messages WHERE conversation_id = $1 AND seq > $2 ORDER BY seq LIMIT $3', [conv, after, limit]);
      return rows.map(toMessage);
    },
    async positions(conv, user) {
      const { rows } = await pool.query('SELECT delivered_seq, read_seq FROM members WHERE conversation_id = $1 AND user_id = $2', [conv, user]);
      return rows[0] ? { delivered: Number(rows[0].delivered_seq), read: Number(rows[0].read_seq) } : null;
    },
    async setPosition(conv, user, pos) {
      // GREATEST: never backwards. LEAST: never beyond the newest message. read implies delivered.
      const { rows } = await pool.query(
        `UPDATE members m SET
           read_seq = GREATEST(m.read_seq, LEAST($3::bigint, c.last_seq)),
           delivered_seq = GREATEST(m.delivered_seq, LEAST(GREATEST($4::bigint, $3::bigint), c.last_seq))
         FROM conversations c
         WHERE c.id = m.conversation_id AND m.conversation_id = $1 AND m.user_id = $2
         RETURNING m.delivered_seq, m.read_seq`,
        [conv, user, pos.read, pos.delivered],
      );
      return rows[0] ? { delivered: Number(rows[0].delivered_seq), read: Number(rows[0].read_seq) } : null;
    },
    async heads(convs) {
      if (convs.length === 0) return new Map();
      const { rows } = await pool.query('SELECT id, last_seq FROM conversations WHERE id = ANY($1)', [convs]);
      return new Map(rows.map((row) => [row.id, Number(row.last_seq)]));
    },
    async createConversation(conv, members) {
      const client = await pool.connect();
      let failure: Error | undefined;
      try {
        await client.query('BEGIN');
        const created = await client.query('INSERT INTO conversations (id) VALUES ($1) ON CONFLICT DO NOTHING', [conv]);
        if (created.rowCount === 1) await client.query('INSERT INTO members (conversation_id, user_id) SELECT $1, unnest($2::text[])', [conv, members]);
        await client.query('COMMIT');
        return created.rowCount === 1;
      } catch (error) {
        failure = error as Error;
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release(failure);
      }
    },
    async ping() {
      await pool.query('SELECT 1');
    },
    close: () => pool.end(),
  };
}
