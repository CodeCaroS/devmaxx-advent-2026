import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

// Everything that is not the public internet: private, loopback, link-local (cloud metadata), CGNAT,
// documentation, multicast and reserved ranges.
const V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '192.88.99.0/24', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3'];
// ::/96 (IPv4-compatible, ::127.0.0.1), ::ffff:0:0:0/96 (SIIT), 2002::/16 (6to4) and 2001::/32 (Teredo) embed IPv4 addresses.
const V6 = ['::/96', '::ffff:0:0:0/96', '2002::/16', '2001::/32', '64:ff9b::/96', '100::/64', '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8'];

export class BlockedAddressError extends Error {}

export type Guard = { allows(address: string): boolean };
export type Resolver = (host: string) => Promise<string[]>;

/** allowCidrs re-opens private ranges on purpose (the demo network). Empty in production. */
export function createGuard(allowCidrs: string[] = []): Guard {
  const blocked = new BlockList();
  for (const cidr of V4) blocked.addSubnet(cidr.split('/')[0], Number(cidr.split('/')[1]), 'ipv4');
  for (const cidr of V6) blocked.addSubnet(cidr.split('/')[0], Number(cidr.split('/')[1]), 'ipv6');
  const allowed = new BlockList(); // "BlockList" used as an allow list
  for (const cidr of allowCidrs) {
    const [net, bits] = cidr.split('/');
    allowed.addSubnet(net, Number(bits), isIP(net) === 6 ? 'ipv6' : 'ipv4');
  }
  return {
    allows(address) {
      const family = isIP(address);
      if (!family) return false;
      const kind = family === 6 ? 'ipv6' : 'ipv4';
      // IPv4 behind an IPv6 prefix (::ffff:127.0.0.1) is checked as IPv4 by BlockList.
      return allowed.check(address, kind) || !blocked.check(address, kind);
    },
  };
}

export const systemResolver: Resolver = async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Resolves the name once and returns the address to connect to. One blocked answer rejects the
 * whole name, so a mixed answer cannot smuggle an internal address in. The caller connects to
 * exactly this address (see fetch.ts), so a second, different DNS answer cannot matter.
 */
export async function resolveChecked(hostname: string, resolve: Resolver, guard: Guard): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await resolve(host);
  if (!addresses.length) throw new BlockedAddressError(`${host} does not resolve`);
  for (const address of addresses) {
    if (!guard.allows(address)) throw new BlockedAddressError(`${host} resolves to blocked address ${address}`);
  }
  return addresses[0];
}
