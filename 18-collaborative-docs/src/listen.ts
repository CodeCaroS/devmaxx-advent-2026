import pg from 'pg';

/** LISTEN needs a connection of its own. If it breaks, a new one is made and onBack catches up on what was missed. */
export function listen(url: string, channel: string, onMessage: (payload: string) => void, onBack: () => void) {
  let stopped = false;
  let client: pg.Client | undefined;
  let connected = false;
  async function start() {
    if (stopped) return;
    const c = (client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000, keepAlive: true }));
    let ended = false;
    const again = () => {
      if (ended) return;
      ended = true;
      connected = false;
      c.end().catch(() => {});
      if (!stopped) setTimeout(start, 500);
    };
    c.on('error', again);
    c.on('end', again);
    c.on('notification', (n) => onMessage(n.payload ?? ''));
    try {
      await c.connect();
      await c.query(`LISTEN ${channel}`);
      connected = true;
      onBack();
    } catch {
      again();
    }
  }
  const first = start();
  return {
    first,
    connected: () => connected,
    async stop() {
      stopped = true;
      await client?.end().catch(() => {});
    },
  };
}
