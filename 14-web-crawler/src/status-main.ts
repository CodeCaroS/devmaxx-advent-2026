import { createServer } from 'node:http';
import { loadConfig } from './config.ts';
import { connectFrontier } from './frontier.ts';

const config = loadConfig();
const frontier = await connectFrontier(config.databaseUrl, { leaseS: config.leaseS, pageBudget: config.pageBudget });

function json(res: import('node:http').ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://status');
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });
    if (url.pathname === '/status') return json(res, 200, await frontier.stats());
    if (url.pathname === '/hosts') {
      const limit = Number(url.searchParams.get('limit') ?? 20);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json(res, 400, { error: 'limit must be 1..500' });
      return json(res, 200, await frontier.hosts(limit, url.searchParams.get('host') ?? undefined));
    }
    json(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error(error);
    json(res, 503, { error: 'Service unavailable' });
  }
});
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1', () => console.log('Status on port', process.env.PORT ?? 3000));

process.on('SIGTERM', () => {
  server.close();
  server.closeAllConnections();
  frontier.close().finally(() => process.exit(0));
});
