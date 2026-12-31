// Which network address a request came from, for limits on what needs no sign-in (docs/portal-sign-in.md, "How many
// sign-ins"). Each proxy adds the address it saw at the end of X-Forwarded-For, so behind N proxies of the operator's own
// the N-th from the right is the caller. Anything further left the caller wrote themselves. The factory counts its callers
// in the same way and passes the header on unchanged, so N is the same number as the factory's.

import type { IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';

/** PORTAL_TRUSTED_PROXY_COUNT, 0 to 8. Null when it is not set: then nobody knows how many proxies are in front. */
export function trustedProxyCount(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env.PORTAL_TRUSTED_PROXY_COUNT ?? '').trim();
  if (!raw) return null;
  if (!/^[0-8]$/.test(raw)) throw new Error('PORTAL_TRUSTED_PROXY_COUNT must be a whole number from 0 to 8');
  return Number(raw);
}

/** One IPv4 address, or the /64 network of an IPv6 address, which one caller has all of. Null when it is neither. */
function addressKey(raw: string): string | null {
  const a = raw.trim().toLowerCase().replace(/^\[([^\]]*)\](?::\d+)?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1').replace(/%.*$/, '').replace(/^::ffff:(?=\d{1,3}\.)/, '');
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return null;
  // The URL parser writes every form of an address the same way.
  const [left, right] = new URL(`http://[${a}]/`).hostname.slice(1, -1).split('::') as [string, string?];
  const [head, tail] = [left ? left.split(':') : [], right ? right.split(':') : []];
  return [...head, ...(right === undefined ? [] : Array<string>(8 - head.length - tail.length).fill('0')), ...tail].slice(0, 4).join(':');
}

/** The caller's address, or null when it is not reliably known. */
export function clientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>, proxies: number | null): string | null {
  if (proxies === null) return null;
  if (proxies === 0) return addressKey(req.socket?.remoteAddress ?? '');
  const chain = String(req.headers['x-forwarded-for'] ?? '').split(',');
  return chain.length >= proxies ? addressKey(chain.at(-proxies)!) : null;
}
