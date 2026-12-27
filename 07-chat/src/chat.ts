export type Message = { conv: string; seq: number; id: string; from: string; body: string; ts: number };
export type Positions = { delivered: number; read: number };

export class ChatError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Postgres is the truth. Everything the hub knows about a message comes from here. */
export type Store = {
  /** Same (conv, user, id) again returns the stored message with duplicate = true. Throws ChatError forbidden/conflict. */
  send(conv: string, user: string, id: string, body: string): Promise<{ message: Message; duplicate: boolean }>;
  fetchAfter(conv: string, after: number, limit: number): Promise<Message[]>;
  /** null when the user is not a member. */
  positions(conv: string, user: string): Promise<Positions | null>;
  /** Only moves forward, never beyond the newest message. null when not a member. */
  setPosition(conv: string, user: string, pos: Positions): Promise<Positions | null>;
  heads(convs: string[]): Promise<Map<string, number>>;
  createConversation(conv: string, members: string[]): Promise<boolean>;
  ping(): Promise<void>;
};

/** Redis Pub/Sub: a fast path only, at most once. Losing a message here must never lose a message for the client. */
export type Bus = {
  publish(message: Message): Promise<void>;
  subscribe(conv: string): void;
  unsubscribe(conv: string): void;
  listen(callback: (message: Message) => void): void;
  up(): boolean;
};

/** What the hub needs from one socket. */
export type Client = {
  send(text: string): void;
  buffered(): number;
  close(code: number, reason: string): void;
};

export const ID = /^[0-9A-Za-z_.:-]{1,64}$/;
export const MAX_BODY = 4000;

type Conn = {
  user: string;
  client: Client;
  subs: Map<string, { cursor: number }>;
  // One connection does one thing at a time: sends keep the client's order, and a catch-up
  // never interleaves with a live message.
  chain: Promise<void>;
  closed: boolean;
};

type Options = {
  store: Store;
  bus: Bus;
  pageSize?: number;
  maxBuffer?: number;
  maxSubs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (text: string) => void;
};

export function createHub(options: Options) {
  const { store, bus } = options;
  const pageSize = options.pageSize ?? 100;
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const maxSubs = options.maxSubs ?? 50;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((text) => console.error(text));
  const conns = new Set<Conn>();
  const byConv = new Map<string, Set<Conn>>();
  const stats = { messages: 0, duplicates: 0, dbCatchups: 0, busFailures: 0 };
  let busFailing = false;

  /** The only way out to a client. One that does not keep up is cut; it catches up from the database. */
  const reply = (conn: Conn, body: object) => {
    if (conn.closed) return false;
    if (conn.client.buffered() > maxBuffer) {
      conn.client.close(1013, 'too slow');
      return false;
    }
    conn.client.send(JSON.stringify(body));
    return true;
  };
  /** An invalid id is not sent back: it can be as long as the whole message. */
  const echo = (id: unknown) => (typeof id === 'string' && ID.test(id) ? id : undefined);
  const enqueue = (conn: Conn, task: () => Promise<void>) => {
    conn.chain = conn.chain.then(task).catch((error) => log(`task failed, reconcile will retry: ${(error as Error).message}`));
  };

  const push = (conn: Conn, m: Message) => reply(conn, { t: 'msg', conv: m.conv, seq: m.seq, id: m.id, from: m.from, body: m.body, ts: m.ts });

  /**
   * The single place where messages reach a client. The cursor is the last seq sent on this connection.
   * Hints are messages already in hand (from Pub/Sub or one shared read), in seq order:
   * - seq == cursor + 1: send it (fast path, no query).
   * - seq <= cursor: already sent (catch-up got it first, or a second publish), drop.
   * - anything else, or no hints: read from the database after the cursor, in pages.
   * Live events and catch-up both end up here and run one after the other, so there is no gap and no duplicate.
   */
  async function pump(conn: Conn, conv: string, hints: Message[] = []) {
    const sub = conn.subs.get(conv);
    if (!sub || conn.closed) return;
    let gap = false;
    for (const hint of hints) {
      if (hint.seq <= sub.cursor) continue;
      if (hint.seq !== sub.cursor + 1) {
        gap = true; // the database decides what is missing
        break;
      }
      if (!push(conn, hint)) return;
      sub.cursor = hint.seq;
    }
    // A short list that applied cleanly is everything there is; a full page may have more behind it.
    if (hints.length > 0 && !gap && hints.length < pageSize) return;
    for (;;) {
      stats.dbCatchups++;
      const page = await store.fetchAfter(conv, sub.cursor, pageSize);
      for (const message of page) {
        if (conn.closed || !push(conn, message)) return;
        sub.cursor = message.seq;
      }
      if (page.length < pageSize) return;
      for (let waited = 0; conn.client.buffered() > maxBuffer / 2 && !conn.closed; waited += 25) {
        if (waited >= 10_000) return void conn.client.close(1013, 'too slow');
        await sleep(25);
      }
    }
  }

  function deliver(message: Message) {
    for (const conn of byConv.get(message.conv) ?? []) enqueue(conn, () => pump(conn, message.conv, [message]));
  }
  bus.listen(deliver);

  async function onSend(conn: Conn, m: Record<string, unknown>) {
    const { conv, id, body } = m;
    if (typeof conv !== 'string' || !ID.test(conv) || typeof id !== 'string' || !ID.test(id)) return reply(conn, { t: 'error', code: 'bad_request', id: echo(id) });
    // Postgres text cannot hold NUL: without this check the store fails, the client is told to retry and retries forever.
    if (typeof body !== 'string' || body.length === 0 || body.length > MAX_BODY || body.includes('\0')) return reply(conn, { t: 'error', code: 'bad_request', id, conv });
    let result;
    try {
      result = await store.send(conv, conn.user, id, body);
    } catch (error) {
      const code = error instanceof ChatError ? error.code : 'unavailable';
      if (code === 'unavailable') log(`send failed: ${(error as Error).message}`);
      return reply(conn, { t: 'error', code, id, conv });
    }
    // Stored first, then acknowledged, then published. The ack never waits for Redis.
    stats.messages++;
    if (result.duplicate) stats.duplicates++;
    reply(conn, { t: 'ack', conv, id, seq: result.message.seq, duplicate: result.duplicate });
    // A resend publishes again: the first publish may be the one that was lost. Receivers drop it by seq.
    deliver(result.message);
    Promise.resolve()
      .then(() => bus.publish(result.message))
      .then(() => {
        if (busFailing) log('Redis publish works again');
        busFailing = false;
      })
      .catch((error) => {
        stats.busFailures++;
        if (!busFailing) log(`Redis publish failed, other replicas fall back to polling: ${(error as Error).message}`);
        busFailing = true;
      });
  }

  async function onSync(conn: Conn, m: Record<string, unknown>) {
    const { conv, after } = m;
    if (typeof conv !== 'string' || !ID.test(conv) || !Number.isSafeInteger(after) || (after as number) < 0) return reply(conn, { t: 'error', code: 'bad_request', conv: echo(conv) });
    if (!conn.subs.has(conv) && conn.subs.size >= maxSubs) return reply(conn, { t: 'error', code: 'too_many_conversations', conv });
    const positions = await store.positions(conv, conn.user);
    if (!positions) return reply(conn, { t: 'error', code: 'forbidden', conv });
    // The device may have dropped during the query above; registering it now would leave it behind for good.
    if (conn.closed) return;
    // Register before reading: from now on live messages for this conversation queue up behind this task.
    // A second sync on the same connection keeps the cursor: the first one may have sent past "after" already.
    if (!conn.subs.has(conv)) conn.subs.set(conv, { cursor: after as number });
    let set = byConv.get(conv);
    if (!set) byConv.set(conv, (set = new Set()));
    if (set.size === 0) bus.subscribe(conv);
    set.add(conn);
    await pump(conn, conv);
    reply(conn, { t: 'caught_up', conv, seq: conn.subs.get(conv)?.cursor, ...positions });
  }

  async function onPos(conn: Conn, m: Record<string, unknown>) {
    const { conv, delivered = 0, read = 0 } = m;
    if (typeof conv !== 'string' || !ID.test(conv) || !Number.isSafeInteger(delivered) || !Number.isSafeInteger(read) || (delivered as number) < 0 || (read as number) < 0) {
      return reply(conn, { t: 'error', code: 'bad_request', conv: echo(conv) });
    }
    const positions = await store.setPosition(conv, conn.user, { delivered: delivered as number, read: read as number });
    reply(conn, positions ? { t: 'pos', conv, ...positions } : { t: 'error', code: 'forbidden', conv });
  }

  async function handle(conn: Conn, raw: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw);
      if (typeof m !== 'object' || m === null) throw new Error('not an object');
    } catch {
      return reply(conn, { t: 'error', code: 'bad_request' });
    }
    try {
      if (m.t === 'send') await onSend(conn, m);
      else if (m.t === 'sync') await onSync(conn, m);
      else if (m.t === 'pos') await onPos(conn, m);
      else reply(conn, { t: 'error', code: 'bad_request' });
    } catch (error) {
      log(`${String(m.t)} failed: ${(error as Error).message}`);
      reply(conn, { t: 'error', code: 'unavailable', conv: echo(m.conv), id: echo(m.id) });
    }
  }

  return {
    stats: () => ({ ...stats, connections: conns.size, conversations: byConv.size, redis: bus.up() ? 'up' : 'down' }),

    attach(user: string, client: Client) {
      const conn: Conn = { user, client, subs: new Map(), chain: Promise.resolve(), closed: false };
      conns.add(conn);
      return {
        message: (raw: string) => enqueue(conn, () => handle(conn, raw)),
        close() {
          conn.closed = true;
          conns.delete(conn);
          for (const conv of conn.subs.keys()) {
            const set = byConv.get(conv);
            set?.delete(conn);
            if (set?.size === 0) {
              byConv.delete(conv);
              bus.unsubscribe(conv);
            }
          }
        },
        /** Resolves when everything queued for this connection has run. */
        idle: () => conn.chain,
      };
    },

    /**
     * Compares the newest seq in the database with every cursor and catches up the ones that are behind.
     * This is what repairs a publish that Redis dropped, and what carries delivery while Redis is down.
     */
    async reconcile() {
      const heads = await store.heads([...byConv.keys()]);
      for (const [conv, set] of byConv) {
        const head = heads.get(conv) ?? 0;
        const behind = [...set].filter((conn) => (conn.subs.get(conv)?.cursor ?? head) < head);
        if (behind.length === 0) continue;
        // One read for all of them, from the oldest cursor: with Redis down every message lands here,
        // and one query per connection would multiply the database load by the number of recipients.
        const oldest = Math.min(...behind.map((conn) => conn.subs.get(conv)!.cursor));
        const page = await store.fetchAfter(conv, oldest, pageSize);
        for (const conn of behind) enqueue(conn, () => pump(conn, conv, page));
      }
    },

    pending: () => Promise.all([...conns].map((conn) => conn.chain)).then(() => undefined),
  };
}
