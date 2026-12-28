// Where Tessa may connect (process/qa-browser.md, "Safety"): a host on the run's allow-list, at an address that is not
// link-local or a cloud metadata service, and not private unless the run says it is testing locally.

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { bareHost, hostAllowed, parseTargetUrl } from './allowlist.ts';

export interface NetworkPolicy {
  allowed_hosts: string[];
  /** Loopback and private ranges, for testing something on this machine or a private network. Off unless set. */
  allow_private_network?: boolean;
}

function block(ranges: Array<[string, number, 'ipv4' | 'ipv6']>): BlockList {
  const list = new BlockList();
  for (const [net, bits, type] of ranges) list.addSubnet(net, bits, type);
  return list;
}

// Refused whatever the run says.
const NEVER = block([
  ['0.0.0.0', 8, 'ipv4'], ['169.254.0.0', 16, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
  // Cloud metadata and platform services that sit outside the link-local range.
  ['100.100.100.200', 32, 'ipv4'], ['192.0.0.192', 32, 'ipv4'], ['168.63.129.16', 32, 'ipv4'],
  ['::', 128, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'], ['fd00:ec2::254', 128, 'ipv6'], ['fd20:ce::254', 128, 'ipv6'],
]);
const PRIVATE = block([
  ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['127.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['198.18.0.0', 15, 'ipv4'],
  ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fec0::', 10, 'ipv6'],
]);
const METADATA_NAMES = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);

/** The 16 bytes of an IPv6 address. */
function ipv6Bytes(address: string): number[] {
  const hex = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1);
  const [head = '', tail] = hex.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255]; });
}

/** The IPv4 address an IPv6 address stands for (mapped, translated, NAT64 or 6to4), if it does. */
function embeddedIpv4(address: string): string | undefined {
  const b = ipv6Bytes(address);
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = (at: number) => b.slice(at, at + 4).join('.');
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return v4(12);
  if (zero(0, 8) && b[8] === 255 && b[9] === 255 && zero(10, 12)) return v4(12);
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && (zero(4, 12) || (b[4] === 0 && b[5] === 1))) return v4(12);
  if (b[0] === 0x20 && b[1] === 0x02) return v4(2);
  if (zero(0, 12) && !(zero(12, 15) && b[15]! <= 1)) return v4(12);
  return undefined;
}

export function addressRefusal(address: string, allow_private_network = false): string | undefined {
  const family = isIP(address.split('%')[0]!);
  if (!family) return `${address} is not an IP address`;
  if (family === 6) {
    const v4 = embeddedIpv4(address);
    if (v4) return addressRefusal(v4, allow_private_network);
  }
  const type = family === 4 ? 'ipv4' : 'ipv6';
  const plain = address.split('%')[0]!;
  if (NEVER.check(plain, type)) return `${address} is a link-local, metadata or reserved address`;
  if (!allow_private_network && PRIVATE.check(plain, type)) return `${address} is a private or loopback address`;
  return undefined;
}

export type Resolution = { ok: true; addresses: Array<{ address: string; family: number }> } | { ok: false; reason: string };

/** Check the host against the policy and resolve it. Callers connect only to the addresses returned here. */
export async function resolveHost(hostname: string, policy: NetworkPolicy): Promise<Resolution> {
  const host = bareHost(hostname);
  // Off the list: refused without even a name lookup.
  if (!hostAllowed(host, policy.allowed_hosts)) return { ok: false, reason: `host ${host} is not on the allow-list` };
  if (METADATA_NAMES.has(host)) return { ok: false, reason: `host ${host} is a cloud metadata service` };
  let addresses: Array<{ address: string; family: number }>;
  if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
  else {
    try {
      addresses = await dnsLookup(host, { all: true });
    } catch {
      return { ok: false, reason: `host ${host} does not resolve` };
    }
  }
  if (!addresses.length) return { ok: false, reason: `host ${host} does not resolve` };
  for (const a of addresses) {
    const refused = addressRefusal(a.address, policy.allow_private_network);
    if (refused) return { ok: false, reason: `host ${host} is refused: ${refused}` };
  }
  return { ok: true, addresses };
}

/** A lookup that answers only with addresses already checked, so a second DNS answer cannot change where we go. */
export function pinnedLookup(addresses: Array<{ address: string; family: number }>): LookupFunction {
  return ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  }) as LookupFunction;
}

export class RefusedError extends Error {}

/** A GET from this process under the same rule as the browser, checking every redirect hop before it is sent. */
export async function guardedGet(url: string, policy: NetworkPolicy, timeoutMs = 10_000): Promise<{ status: number; body: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let next = url;
  for (let hop = 0; hop <= 5; hop++) {
    const parsed = parseTargetUrl(next);
    if ('error' in parsed) throw new RefusedError(parsed.error);
    const resolved = await resolveHost(parsed.hostname, policy);
    if (!resolved.ok) throw new RefusedError(resolved.reason);
    const send = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const res = await new Promise<{ status: number; body: string; location?: string }>((done, fail) => {
      const req = send(parsed, { signal, lookup: pinnedLookup(resolved.addresses), agent: false }, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (d) => { body += d; if (body.length > 5_000_000) req.destroy(new Error('response too large')); });
        r.on('end', () => done({ status: r.statusCode ?? 0, body, location: r.headers.location }));
        r.on('error', fail);
      });
      req.on('error', fail);
      req.end();
    });
    if (res.status < 300 || res.status >= 400 || !res.location) return { status: res.status, body: res.body };
    next = new URL(res.location, parsed).toString();
  }
  throw new Error('too many redirects');
}
