// robots.txt after RFC 9309.
type Rule = { allow: boolean; length: number; pattern: RegExp };
export type Robots = { rules: Rule[]; crawlDelayS: number | null };

export const ALLOW_ALL: Robots = { rules: [], crawlDelayS: null };
export const MAX_ROBOTS_BYTES = 500 * 1024; // RFC 9309: parse at least 500 KiB

function compile(path: string): Rule['pattern'] {
  // "*" matches any run of characters, a final "$" anchors the end, everything else is literal.
  const anchored = path.endsWith('$');
  const body = (anchored ? path.slice(0, -1) : path).split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('^' + body.join('.*') + (anchored ? '$' : ''), 's');
}

/** Groups are lines of user-agent followed by rules. The groups naming our token are merged, otherwise those for "*". */
export function parseRobots(text: string, token: string): Robots {
  const groups: { agents: string[]; rules: Rule[]; delay: number | null }[] = [];
  let current: (typeof groups)[number] | null = null;
  let collectingAgents = false;
  for (const raw of text.slice(0, MAX_ROBOTS_BYTES).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || !collectingAgents) groups.push((current = { agents: [], rules: [], delay: null }));
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
    } else if (key === 'allow' || key === 'disallow') {
      collectingAgents = false;
      // "Disallow:" without a value allows everything, so it creates no rule.
      if (current && value) current.rules.push({ allow: key === 'allow', length: value.length, pattern: compile(value) });
    } else if (key === 'crawl-delay') {
      collectingAgents = false;
      const seconds = Number(value);
      if (current && Number.isFinite(seconds) && seconds >= 0) current.delay = seconds;
    }
  }
  const named = groups.filter((g) => g.agents.includes(token.toLowerCase()));
  const chosen = named.length ? named : groups.filter((g) => g.agents.includes('*'));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelayS: chosen.find((g) => g.delay !== null)?.delay ?? null,
  };
}

/** The longest matching rule wins; on a tie Allow wins; no match means allowed. */
export function isAllowed(robots: Robots, pathAndQuery: string): boolean {
  let best: Rule | null = null;
  for (const rule of robots.rules) {
    if (!rule.pattern.test(pathAndQuery)) continue;
    if (!best || rule.length > best.length || (rule.length === best.length && rule.allow)) best = rule;
  }
  return best ? best.allow : true;
}
