// Preview/non-prod host allow-list. Production hosts are refused and no request is sent.

const PRODUCTION_HOST = /(^|\.)(prod|production)(\.|$)/i;

export interface AllowDecision {
  ok: boolean;
  host: string;
  reason?: string;
}

export function parseTarget(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw Object.assign(new Error('blocked: target_url is not a valid URL'), { code: 'blocked' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('blocked: target_url must be http or https'), { code: 'blocked' });
  }
  return parsed;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((entry) => {
    const a = entry.trim().toLowerCase();
    if (!a) return false;
    if (a.startsWith('*.')) return h === a.slice(2) || h.endsWith(a.slice(1));
    if (a.startsWith('.')) return h === a.slice(1) || h.endsWith(a);
    return h === a;
  });
}

export function checkAllowList(targetUrl: string, allowedHosts: string[]): AllowDecision {
  const parsed = parseTarget(targetUrl);
  const host = parsed.hostname;
  if (PRODUCTION_HOST.test(host) && !hostAllowed(host, allowedHosts)) {
    return { ok: false, host, reason: `host ${host} looks like production and is not on the preview allow-list` };
  }
  if (!allowedHosts.length) {
    return { ok: false, host, reason: 'no preview/non-prod hosts are allow-listed' };
  }
  if (!hostAllowed(host, allowedHosts)) {
    return { ok: false, host, reason: `host ${host} is not on the preview/non-prod allow-list` };
  }
  return { ok: true, host };
}
