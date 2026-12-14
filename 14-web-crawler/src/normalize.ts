/**
 * Canonical form of a URL, or null if it must not be crawled.
 * The WHATWG parser already lowercases the host, drops default ports, resolves dot segments,
 * converts IDN to punycode and turns an empty path into "/". On top of that: no fragment, no
 * credentials, no trailing dot in the host, no empty "?".
 * The query is NOT sorted: servers may depend on the order, and the content hash catches the
 * remaining duplicates anyway.
 */
export function normalizeUrl(input: string, base?: string, maxLength = 2000): string | null {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hostname = url.hostname.replace(/\.$/, '');
  if (!url.hostname) return null;
  url.hash = '';
  if (!url.search) url.search = '';
  return url.href.length <= maxLength ? url.href : null;
}

/** The queue key: scheme, host and port. robots.txt is valid for exactly this. */
export function originOf(url: string): string {
  return new URL(url).origin;
}

export function pathOf(url: string): string {
  const { pathname, search } = new URL(url);
  return pathname + search;
}
