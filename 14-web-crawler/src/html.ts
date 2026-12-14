import { Parser } from 'htmlparser2';
import { normalizeUrl } from './normalize.ts';

export type Extracted = { links: string[]; noindex: boolean; nofollow: boolean };

/** Directives from <meta name="robots|<token>"> or an X-Robots-Tag header value. */
export function robotsDirectives(content: string): { noindex: boolean; nofollow: boolean } {
  const words = content.toLowerCase().split(/[\s,]+/);
  return { noindex: words.includes('noindex') || words.includes('none'), nofollow: words.includes('nofollow') || words.includes('none') };
}

/**
 * Links of a page. Decisions: a link with rel="nofollow" is not followed; <meta name="robots"
 * content="nofollow"> drops all links of the page; "noindex" means the body is not stored (see worker.ts).
 * Only a[href]; frames, scripts and forms are ignored on purpose.
 */
export function extract(html: string, pageUrl: string, token: string, maxUrlLength: number): Extracted {
  const result: Extracted = { links: [], noindex: false, nofollow: false };
  let base = pageUrl;
  let baseSet = false;
  const seen = new Set<string>();
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'base' && attrs.href && !baseSet) {
        baseSet = true;
        base = normalizeUrl(attrs.href, pageUrl, maxUrlLength) ?? pageUrl;
      } else if (name === 'meta' && ['robots', token].includes((attrs.name ?? '').toLowerCase())) {
        const d = robotsDirectives(attrs.content ?? '');
        result.noindex ||= d.noindex;
        result.nofollow ||= d.nofollow;
      } else if (name === 'a' && attrs.href) {
        if (/\bnofollow\b/i.test(attrs.rel ?? '')) return;
        const url = normalizeUrl(attrs.href, base, maxUrlLength);
        if (url && !seen.has(url)) {
          seen.add(url);
          result.links.push(url);
        }
      }
    },
  });
  parser.write(html);
  parser.end();
  return result;
}
