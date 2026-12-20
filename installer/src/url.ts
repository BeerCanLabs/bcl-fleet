const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Factory URL: https, or http on loopback for local bring-up. No credentials in the URL. */
export function normalizeFactoryUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('factory URL is not a URL'); }
  if (u.username || u.password) throw new Error('factory URL must not contain credentials');
  if (u.protocol === 'https:') { /* ok */ }
  else if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) { /* local bring-up */ }
  else throw new Error('factory URL must be https (http is allowed only on loopback)');
  u.hash = '';
  u.search = '';
  return u.toString().replace(/\/$/, '');
}

export function factoryHost(url: string): string {
  return new URL(url).host.replace(/[^A-Za-z0-9.-]/g, '_');
}
// Factory URL guard. Loopback is allowed so a factory double can be used.
// A live factory is refused unless the caller passes --allow-live, which this epic does not use.

export function parseFactoryUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('factory URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('factory URL must be http or https');
  }
  return url;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function assertInstallTarget(raw: string, allowLive: boolean): URL {
  const url = parseFactoryUrl(raw);
  if (!allowLive && !isLoopbackHost(url.hostname)) {
    throw new Error(`refusing non-loopback factory ${url.hostname}; use a local factory double`);
  }
  return url;
}
