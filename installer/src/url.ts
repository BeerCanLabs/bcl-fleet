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
