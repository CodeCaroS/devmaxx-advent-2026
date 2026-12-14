import { startDns } from './dns.ts';
import { createFakeWeb } from './web.ts';

const num = (name: string, fallback: number) => (process.env[name] ? Number(process.env[name]) : fallback);

if (process.argv[2] === 'dns') {
  startDns(process.env.FAKE_WEB_IP ?? '127.0.0.1');
  console.log('Fake DNS on port 53');
} else {
  const { server } = createFakeWeb({
    hosts: num('FAKE_HOSTS', 300),
    pages: num('FAKE_PAGES', 30),
    minDelayMs: num('MIN_DELAY_MS', 1000),
    maxCrawlDelayMs: num('MAX_CRAWL_DELAY_S', 30) * 1000,
    changeMs: num('FAKE_CHANGE_MS', 20_000),
  });
  server.listen(Number(process.env.PORT ?? 80), process.env.HOST ?? '0.0.0.0', () => console.log('Fake web ready'));
  process.on('SIGTERM', () => process.exit(0));
}
