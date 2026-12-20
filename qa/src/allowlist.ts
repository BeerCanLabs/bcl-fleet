import type { TargetKind } from './types.ts';

export interface AllowDecision {
  ok: boolean;
  reason?: string;
  url?: URL;
}

const PROD_LABEL = /(^|\.)(prod|production)(\.|$)/i;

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
  const host = hostname.toLowerCase();
  return allowed_hosts.some((allowed) => {
    const a = allowed.toLowerCase().replace(/^\*\./, '');
    if (allowed.startsWith('*.')) return host === a || host.endsWith(`.${a}`);
    return host === a;
  });
}

export function checkTarget(target_url: string, target_kind: TargetKind | string | undefined, allowed_hosts: string[]): AllowDecision {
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
  if (PROD_LABEL.test(parsed.hostname) && target_kind !== 'non-prod') {
    return { ok: false, reason: `host ${parsed.hostname} looks like production` };
  }
  return { ok: true, url: parsed };
}

export function navigationAllowed(url: string, allowed_hosts: string[]): boolean {
  const parsed = parseTargetUrl(url);
  if ('error' in parsed) return false;
  return hostAllowed(parsed.hostname, allowed_hosts);
}
