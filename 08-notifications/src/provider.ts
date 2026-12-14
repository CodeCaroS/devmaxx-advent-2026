// Fake push provider for tests and the compose stack. It misbehaves on purpose and is configurable at runtime
// (POST /config). It knows no real device: it only remembers which notification ids it received.
import { createServer } from 'node:http';

export interface FakeConfig {
  latencyMs: number;
  jitterMs: number;
  errorRate: number; // 500 before anything was accepted
  rate429: number; // random 429 with Retry-After
  maxPerSecond: number; // real limit, 0 = off
  lostRate: number; // accepted and recorded, but the connection dies before the answer
  retryAfterSec: number;
}

export function createFakeProvider(initial: Partial<FakeConfig> = {}, random = Math.random) {
  const cfg: FakeConfig = { latencyMs: 40, jitterMs: 20, errorRate: 0, rate429: 0, maxPerSecond: 0, lostRate: 0, retryAfterSec: 1, ...initial };
  const copies = new Map<string, number>();
  const stat = { received: 0, errors: 0, throttled: 0, lost: 0, invalid: 0 };
  let second = 0;
  let inSecond = 0;

  const server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '/').split('?')[0];
    let text = '';
    for await (const chunk of req) text += chunk;
    if (path === '/health') return reply(200, { ok: true });
    if (path === '/stats') {
      const unique = copies.size;
      return reply(200, { ...stat, unique, duplicates: stat.received - unique, config: cfg });
    }
    if (path === '/config' && req.method === 'POST') return reply(200, Object.assign(cfg, JSON.parse(text || '{}')));
    if (path === '/reset' && req.method === 'POST') {
      copies.clear();
      Object.assign(stat, { received: 0, errors: 0, throttled: 0, lost: 0, invalid: 0 });
      return reply(200, { ok: true });
    }
    if (path !== '/send' || req.method !== 'POST') return reply(404, { error: 'not found' });

    const now = Math.floor(Date.now() / 1000);
    if (now !== second) (second = now), (inSecond = 0);
    inSecond++;
    if ((cfg.maxPerSecond > 0 && inSecond > cfg.maxPerSecond) || random() < cfg.rate429) {
      stat.throttled++;
      return reply(429, { error: 'slow down' }, { 'retry-after': String(cfg.retryAfterSec) });
    }
    await new Promise((resolve) => setTimeout(resolve, cfg.latencyMs + random() * cfg.jitterMs));
    const msg = JSON.parse(text);
    if (typeof msg.token === 'string' && msg.token.startsWith('invalid')) {
      stat.invalid++;
      return reply(410, { error: 'Unregistered' });
    }
    if (random() < cfg.errorRate) {
      stat.errors++;
      return reply(500, { error: 'internal' });
    }
    const id = req.headers['x-notification-id'] as string;
    stat.received++;
    copies.set(id, (copies.get(id) ?? 0) + 1);
    if (random() < cfg.lostRate) {
      stat.lost++;
      return req.socket.destroy(); // the push is accepted, the answer never arrives
    }
    reply(200, { accepted: true });
  });
  return { server, cfg, stat, copies };
}

if (import.meta.main) {
  const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
  const { server } = createFakeProvider({
    latencyMs: env('LATENCY_MS', 40),
    jitterMs: env('JITTER_MS', 20),
    errorRate: env('ERROR_RATE', 0),
    rate429: env('RATE_429', 0),
    maxPerSecond: env('MAX_PER_SECOND', 0),
    lostRate: env('LOST_RATE', 0),
    retryAfterSec: env('RETRY_AFTER_SEC', 1),
  });
  const port = env('PORT', 4000);
  server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`Fake push provider on port ${port}`));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
