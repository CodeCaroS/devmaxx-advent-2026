export type Config = ReturnType<typeof loadConfig>;

const num = (env: NodeJS.ProcessEnv, name: string, fallback: number) => {
  const value = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number >= 0`);
  return value;
};
const list = (value: string | undefined) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://crawl:crawl@localhost:5432/crawl',
    bodyDir: env.BODY_DIR ?? './bodies',
    // Generic identity with a placeholder contact. Replace it before any real crawl.
    userAgent: env.USER_AGENT ?? 'AdventCrawler/1.0 (+https://example.invalid/bot-info)',
    robotsToken: 'adventcrawler',
    seeds: list(env.SEEDS), // empty by default: nothing is crawled unless the operator says so
    scopeSuffix: env.SCOPE_SUFFIX ?? '', // only hosts ending like this are followed; empty = no restriction
    allowCidrs: list(env.ALLOW_CIDRS), // private ranges that may be crawled (demo network only); empty = none
    concurrency: num(env, 'CONCURRENCY', 32),
    minDelayMs: num(env, 'MIN_DELAY_MS', 1000),
    maxCrawlDelayMs: num(env, 'MAX_CRAWL_DELAY_S', 30) * 1000,
    leaseS: num(env, 'LEASE_S', 60), // must be longer than one request, see fetchTimeoutMs
    fetchTimeoutMs: num(env, 'FETCH_TIMEOUT_MS', 10_000),
    maxBodyBytes: num(env, 'MAX_BODY_BYTES', 2 * 1024 * 1024),
    maxDepth: num(env, 'MAX_DEPTH', 10),
    maxUrlLength: num(env, 'MAX_URL_LENGTH', 2000),
    pageBudget: num(env, 'PAGE_BUDGET', 200), // known URLs per host
    maxLinksPerPage: num(env, 'MAX_LINKS_PER_PAGE', 100),
    maxRedirects: num(env, 'MAX_REDIRECTS', 5),
    maxAttempts: num(env, 'MAX_ATTEMPTS', 4),
    maxBackoffMs: num(env, 'MAX_BACKOFF_S', 3600) * 1000,
    robotsTtlMs: 24 * 3600 * 1000,
    robotsRetryMs: num(env, 'ROBOTS_RETRY_S', 600) * 1000,
    recrawlInitialS: num(env, 'RECRAWL_INITIAL_S', 24 * 3600),
    recrawlMinS: num(env, 'RECRAWL_MIN_S', 3600),
    recrawlMaxS: num(env, 'RECRAWL_MAX_S', 30 * 24 * 3600),
  };
}
