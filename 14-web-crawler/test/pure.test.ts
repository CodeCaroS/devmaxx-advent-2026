import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extract } from '../src/html.ts';
import { normalizeUrl } from '../src/normalize.ts';
import { ALLOW_ALL, isAllowed, parseRobots } from '../src/robots.ts';
import { backoffMs, nextInterval, parseRetryAfter } from '../src/schedule.ts';
import { BlockedAddressError, createGuard, resolveChecked } from '../src/ssrf.ts';

test('URL normalisation', () => {
  const cases: [string, string | null][] = [
    ['HTTP://Example.COM:80/a/./b/../c#frag', 'http://example.com/a/c'],
    ['https://example.com:443', 'https://example.com/'],
    ['https://example.com:8443/x', 'https://example.com:8443/x'],
    ['http://example.com./x', 'http://example.com/x'],
    ['http://example.com/x?', 'http://example.com/x'],
    ['http://example.com/x?b=2&a=1', 'http://example.com/x?b=2&a=1'], // the query is not reordered
    ['http://bücher.example/', 'http://xn--bcher-kva.example/'],
    ['http://2130706433/', 'http://127.0.0.1/'], // a decimal address is an IP literal, the guard sees 127.0.0.1
    ['ftp://example.com/', null],
    ['javascript:alert(1)', null],
    ['file:///etc/passwd', null],
    ['http://user:pw@example.com/', null],
    ['http://', null],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeUrl(input), expected, input);
  assert.equal(normalizeUrl('../up?x=1#y', 'http://example.com/a/b/c'), 'http://example.com/a/up?x=1');
  assert.equal(normalizeUrl('/' + 'a'.repeat(3000), 'http://example.com/'), null);
});

test('robots.txt: groups, longest match, wildcards', () => {
  const text = `# comment
User-agent: otherbot
Disallow: /

User-agent: AdventCrawler
User-agent: second
Disallow: /private/
Allow: /private/public/
Disallow: /*.pdf$
Disallow: /tmp*cache
Crawl-delay: 4
Disallow:

User-agent: *
Disallow: /
`;
  const r = parseRobots(text, 'adventcrawler');
  assert.equal(r.crawlDelayS, 4);
  assert.equal(isAllowed(r, '/index.html'), true);
  assert.equal(isAllowed(r, '/private/a'), false);
  assert.equal(isAllowed(r, '/private/public/a'), true, 'the longer Allow beats the shorter Disallow');
  assert.equal(isAllowed(r, '/doc.pdf'), false);
  assert.equal(isAllowed(r, '/doc.pdf?x=1'), true, '$ anchors the end');
  assert.equal(isAllowed(r, '/tmp/x/cache'), false);
  // Without a group of our own, "*" applies.
  assert.equal(isAllowed(parseRobots(text, 'unknownbot'), '/index.html'), false);
});

test('robots.txt: wildcards and end anchor in every position', () => {
  const blocked = (rule: string, path: string) => !isAllowed(parseRobots(`User-agent: *\nDisallow: ${rule}`, 'x'), path);
  for (const [rule, path, expected] of [
    ['/a$', '/a', true], ['/a$', '/ab', false], ['/*.pdf$', '/x/y.pdf', true], ['/*.pdf$', '/x.pdf?a=1', false], ['/*.pdf', '/x.pdf?a=1', true],
    ['/a*b*c', '/a-b-c-d', true], ['/a*b*c', '/a-c-b', false], ['/a*$', '/abc', true], ['*', '/x', true], ['/*ab$', '/abab', true], ['/a*a$', '/a', false],
    ['/a**b$', '/ab', true], ['/a.c', '/abc', false], ['/*x*x$', '/x', false], ['/*x*x$', '/xx', true],
  ] as const) assert.equal(blocked(rule, path), expected, `${rule} on ${path}`);
});

test('robots.txt: a hostile pattern cannot keep the crawler busy', () => {
  const robots = parseRobots(`User-agent: *\nDisallow: /${'*a'.repeat(200)}*b$`, 'x');
  const began = performance.now();
  assert.equal(isAllowed(robots, `/${'a'.repeat(2000)}`), true);
  assert.ok(performance.now() - began < 100);
});

test('robots.txt: a tie goes to Allow, an empty file and no group allow everything, merged groups', () => {
  const tie = parseRobots('User-agent: *\nDisallow: /a\nAllow: /a\n', 'x');
  assert.equal(isAllowed(tie, '/a'), true);
  assert.equal(isAllowed(parseRobots('', 'x'), '/anything'), true);
  assert.equal(isAllowed(parseRobots('User-agent: other\nDisallow: /\n', 'x'), '/a'), true);
  const merged = parseRobots('User-agent: x\nDisallow: /a\n\nUser-agent: X\nDisallow: /b\n', 'x');
  assert.deepEqual(['/a', '/b', '/c'].map((p) => isAllowed(merged, p)), [false, false, true]);
  assert.equal(isAllowed(ALLOW_ALL, '/'), true);
  const bom = parseRobots('\uFEFFUser-agent: *\r\nDisallow: /x\r\n', 'x');
  assert.equal(isAllowed(bom, '/x'), false);
  assert.equal(parseRobots('User-agent: *\nCrawl-delay: soon\n', 'x').crawlDelayS, null);
});

test('links: nofollow, base, meta robots, entities, duplicates', () => {
  const html = `<html><head><base href="/dir/"><meta name="robots" content="noindex, follow"></head><body>
    <a href="a.html">a</a> <a href="a.html#frag">again</a> <a href="/b?x=1&amp;y=2">b</a>
    <a href="/skip" rel="noopener nofollow">no</a> <a href="mailto:x@example.com">mail</a> <a>none</a>
    <a href="http://other.example/c">c</a></body></html>`;
  const page = extract(html, 'http://example.com/p', 'adventcrawler', 2000);
  assert.deepEqual(page.links, ['http://example.com/dir/a.html', 'http://example.com/b?x=1&y=2', 'http://other.example/c']);
  assert.equal(page.noindex, true);
  assert.equal(page.nofollow, false);
  assert.equal(extract('<meta name="AdventCrawler" content="nofollow">', 'http://example.com/', 'adventcrawler', 2000).nofollow, true);
  assert.equal(extract('<meta name="robots" content="none">', 'http://example.com/', 'adventcrawler', 2000).noindex, true);
});

test('schedule: Retry-After, backoff, recrawl interval', () => {
  assert.equal(parseRetryAfter('120', 0), 120_000);
  assert.equal(parseRetryAfter('Thu, 01 Jan 1970 00:01:00 GMT', 0), 60_000);
  assert.equal(parseRetryAfter('Thu, 01 Jan 1970 00:01:00 GMT', 90_000), 0);
  assert.equal(parseRetryAfter('soon', 0), null);
  assert.equal(parseRetryAfter(undefined, 0), null);
  assert.deepEqual([1, 2, 3, 10].map((n) => backoffMs(n, 1000, 8000)), [1000, 2000, 4000, 8000]);
  const o = { initialS: 86_400, minS: 3600, maxS: 30 * 86_400 };
  assert.equal(nextInterval(null, false, o), 86_400);
  assert.equal(nextInterval(86_400, false, o), 172_800);
  assert.equal(nextInterval(86_400, true, o), 43_200);
  assert.equal(nextInterval(3600, true, o), 3600, 'not below the minimum');
  assert.equal(nextInterval(20 * 86_400, false, o), 30 * 86_400, 'never more than one month');
});

test('SSRF guard: private, loopback, link-local and mapped addresses are blocked', () => {
  const guard = createGuard();
  for (const bad of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', 'not an address',
    '::127.0.0.1', '::a00:1', '::ffff:0:7f00:1', '2002:7f00:1::', '2001::1', '64:ff9b::7f00:1', '100.127.255.255', '0.255.255.255', '169.254.0.1']) {
    assert.equal(guard.allows(bad), false, bad);
  }
  for (const good of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(guard.allows(good), true, good);
  const demo = createGuard(['10.99.0.0/24']);
  assert.equal(demo.allows('10.99.0.10'), true);
  assert.equal(demo.allows('10.0.0.5'), false, 'only the named range is opened');
  assert.equal(demo.allows('127.0.0.1'), false);
});

test('SSRF guard: one blocked answer rejects the name; IP literals are checked too', async () => {
  const guard = createGuard();
  await assert.rejects(resolveChecked('evil.example', async () => ['93.184.216.34', '10.0.0.1'], guard), BlockedAddressError);
  await assert.rejects(resolveChecked('[::1]', async () => ['93.184.216.34'], guard), BlockedAddressError);
  await assert.rejects(resolveChecked('127.0.0.1', async () => [], guard), BlockedAddressError);
  await assert.rejects(resolveChecked('nothing.example', async () => [], guard), BlockedAddressError);
  assert.equal(await resolveChecked('ok.example', async () => ['93.184.216.34'], guard), '93.184.216.34');
});
