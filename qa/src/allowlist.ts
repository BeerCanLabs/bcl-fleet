import { isIP } from 'node:net';
import { addressRefusal } from './network.ts';
import type { TargetKind } from './types.ts';

export interface AllowDecision {
  ok: boolean;
  reason?: string;
  url?: URL;
}

const PROD_LABEL = /(^|[.-])(prod|production|prd)\d*([.-]|$)/i;

export function looksLikeProduction(hostname: string): boolean {
  return PROD_LABEL.test(bareHost(hostname).replace(/non-prod(uction)?/g, 'test'));
}

/** Lower case, without IPv6 brackets or a trailing dot, so one host has one spelling. */
export function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

export function parseTargetUrl(target: string): URL | { error: string } {
  try {
    const url = new URL(target);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: `target URL must be http or https, got ${url.protocol}` };
    return url;
  } catch {
    return { error: 'target URL is not a valid URL' };
  }
}

export function hostAllowed(hostname: string, allowed_hosts: string[]): boolean {
  const host = bareHost(hostname);
  return allowed_hosts.some((allowed) => {
    const a = bareHost(allowed.replace(/^\*\./, ''));
    if (allowed.startsWith('*.')) return host === a || host.endsWith(`.${a}`);
    return host === a;
  });
}

/**
 * `production` is the run's own statement about the target, separate from `target_kind`: true refuses it; false says a
 * host whose name looks like production is not production. Unset, such a name is refused.
 */
export function checkTarget(
  target_url: string,
  target_kind: TargetKind | string | undefined,
  allowed_hosts: string[],
  opts: { production?: boolean } = {},
): AllowDecision {
  if (!target_url) return { ok: false, reason: 'no preview or non-production URL was given' };
  if (target_kind !== 'preview' && target_kind !== 'non-prod') {
    return { ok: false, reason: 'target_kind must be preview or non-prod' };
  }
  if (!allowed_hosts.length) return { ok: false, reason: 'allowed_hosts is empty; refusing to open a browser' };
  const parsed = parseTargetUrl(target_url);
  if ('error' in parsed) return { ok: false, reason: parsed.error };
  if (!hostAllowed(parsed.hostname, allowed_hosts)) {
    return { ok: false, reason: `host ${parsed.hostname} is not on the allow-list` };
  }
  if (opts.production === true) return { ok: false, reason: 'the target is declared production' };
  if (looksLikeProduction(parsed.hostname) && opts.production !== false) {
    return { ok: false, reason: `host ${parsed.hostname} looks like production; state production: false if it is not` };
  }
  // A literal address that no run may use. Names, and private ranges, are checked when resolved (network.ts).
  const host = bareHost(parsed.hostname);
  const refused = isIP(host) ? addressRefusal(host, true) : undefined;
  if (refused) return { ok: false, reason: `host ${parsed.hostname} is refused: ${refused}` };
  return { ok: true, url: parsed };
}

export function navigationAllowed(url: string, allowed_hosts: string[]): boolean {
  const parsed = parseTargetUrl(url);
  if ('error' in parsed) return false;
  return hostAllowed(parsed.hostname, allowed_hosts);
}
