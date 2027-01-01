// The Product Portal as a factory add-on service (docs/portal-sign-in.md, "The Portal as a factory add-on service").
// The factory serves the Portal under a base path such as /fleet and passes the path unchanged. The Portal's
// routes and pages are written from `/`; this module strips the base path from each request and adds it to every
// redirect, cookie path, page link, browser-code path and JSON link field in the answer. With no base path,
// nothing changes.

import { join } from 'node:path';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

/** The Portal's own top-level routes. A quoted path starting with one of these is a Portal path. */
const ROUTES = '(?:ui|api|portal-api|auth|settings|healthz|readyz)';
const END = '(?=[/?#"\'`])';

/** '' for no base path, otherwise a path such as `/fleet` (no trailing slash). Throws on a malformed path. */
export function normalizeBasePath(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (!v || v === '/') return '';
  if (!/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+\/?$/.test(v)) throw new Error(`base path must look like /fleet (got ${JSON.stringify(v)})`);
  return v.replace(/\/+$/, '');
}

/**
 * Fills the Portal's settings from the factory's add-on variables, keeping any value already set
 * (docs/portal-sign-in.md, "Settings the Portal fills in").
 */
export function applyAddonEnv(env: NodeJS.ProcessEnv = process.env): void {
  const set = (k: string, v: string | undefined) => {
    if (v && !env[k]?.trim()) env[k] = v;
  };
  const base = normalizeBasePath(env.ADDON_BASE_PATH);
  const publicFactory = env.FACTORY_PUBLIC_URL?.trim().replace(/\/+$/, '');
  const dataDir = env.ADDON_DATA_DIR?.trim();
  if (base) set('PORTAL_BASE_PATH', base);
  set('PORTAL_FACTORY_URL', publicFactory);
  if (publicFactory) set('PORTAL_PUBLIC_URL', publicFactory + normalizeBasePath(env.PORTAL_BASE_PATH));
  set('PORTAL_FACTORY_INTERNAL_URL', env.FACTORY_URL?.trim());
  // The factory registers a first-party client for the add-on (its AS5); with it the Portal asks for `admin`.
  const addonClient = env.ADDON_OAUTH_CLIENT_ID?.trim();
  if (addonClient && !env.PORTAL_FACTORY_CLIENT_ID?.trim()) {
    env.PORTAL_FACTORY_CLIENT_ID = addonClient;
    set('PORTAL_FACTORY_SCOPE', 'admin');
  }
  if (dataDir) {
    set('PORTAL_DATA_DIR', dataDir);
    set('BCL_FLEET_STATE_DIR', join(dataDir, 'fleet-state'));
    set('BCL_FLEET_HOME', join(dataDir, 'fleet-home'));
  }
}

/** Adds the base path to a Portal path (`/ui/setup` -> `/fleet/ui/setup`). Other values are returned unchanged. */
export function withBase(path: string, base: string): string {
  if (!base || !path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return path;
  if (path === base || path.startsWith(base + '/') || path.startsWith(base + '?') || path.startsWith(base + '#')) return path;
  return base + path;
}

/** Strips the base path from a request URL. Null when the URL is outside the base path. */
export function stripBase(url: string, base: string): string | null {
  if (!base) return url;
  if (url === base) return '/';
  if (url.startsWith(base + '/')) return url.slice(base.length);
  if (url.startsWith(base + '?') || url.startsWith(base + '#')) return '/' + url.slice(base.length);
  return null;
}

/** Cookie `Path=/...` -> `Path=<base>/...`. */
export function cookieWithBase(cookie: string, base: string): string {
  if (!base) return cookie;
  return cookie.replace(/;\s*Path=(\/[^;]*)/i, (_m, p: string) => `; Path=${p === '/' ? base : withBase(p, base)}`);
}

/** The Portal's parts of a map page. The rest is the page the intent map skill drew, which stays as it is (docs/archie-intent-map.md, section 11). */
const PORTAL_PART = /<!--portal-->[\s\S]*?<!--\/portal-->/g;

/**
 * Puts a part of the Portal into a page, at this place. On a page with marked parts only those get the base path, so the part
 * is marked too, unless the place is in a marked part already: marks inside marks would end the outer part too early.
 */
export function putIn(page: string, at: number, own: string): string {
  const before = page.slice(0, at), part = own.replace(/<!--\/?portal-->/g, '');
  const marked = page.includes('<!--portal-->') && before.lastIndexOf('<!--portal-->') <= before.lastIndexOf('<!--/portal-->');
  return before + (marked ? `<!--portal-->${part}<!--/portal-->` : part) + page.slice(at);
}

/** Adds the base path to the Portal paths in a page or in browser code. */
export function rewriteDocument(text: string, base: string): string {
  if (!base) return text;
  if (text.includes('<!--portal-->')) return text.replace(PORTAL_PART, (part) => rewriteText(part, base));
  return rewriteText(text, base);
}

function rewriteText(text: string, base: string): string {
  return text
    // Links to the start page, in a page's attributes only.
    .replace(/\b(href|action|formaction)=(["'])\/(?=[?#]|\2)/g, (_m, a: string, q: string) => `${a}=${q}${base}/`)
    // Any quoted Portal path, not one inside a JSON or JS string (an escaped quote).
    .replace(new RegExp(`(?<!\\\\)(["'\`])\\/(?=${ROUTES}${END})`, 'g'), (_m, q: string) => `${q}${base}/`);
}

/** Adds the base path to link fields in a JSON answer: `url`, `href`, `location` and names ending in Url or Href. */
export function rewriteJson(text: string, base: string): string {
  if (!base) return text;
  return text.replace(
    new RegExp(`("(?:url|href|location|[A-Za-z0-9_]+(?:Url|Href))"\\s*:\\s*")\\/(?=${ROUTES}${END}|")`, 'g'),
    (_m, head: string) => `${head}${base}/`,
  );
}

type Kind = 'document' | 'json' | null;
function kindOf(contentType: unknown): Kind {
  const t = String(contentType ?? '').toLowerCase();
  if (t.includes('text/html') || t.includes('javascript')) return 'document';
  if (t.includes('application/json')) return 'json';
  return null;
}

function headerValue(headers: OutgoingHttpHeaders, name: string): unknown {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

function rewriteHeaders(headers: OutgoingHttpHeaders, base: string, kind: Kind): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (key === 'location' && typeof v === 'string') out[k] = withBase(v, base);
    else if (key === 'set-cookie' && v !== undefined) out[k] = Array.isArray(v) ? v.map((c) => cookieWithBase(String(c), base)) : cookieWithBase(String(v), base);
    else if (key === 'content-length' && kind) continue;
    else out[k] = v;
  }
  return out;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

/**
 * Serves a handler written from `/` under a base path. A request outside the base path gets 404. With an empty
 * base path the handler is returned unchanged.
 */
export function withBasePath(handler: Handler, base: string): Handler {
  if (!base) return handler;
  return (req, res) => {
    const inner = stripBase(req.url ?? '/', base);
    if (inner === null) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    req.url = inner;

    let kind: Kind = null;
    const chunks: Buffer[] = [];
    const origWriteHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
    const origSetHeader = res.setHeader.bind(res);
    const origWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => ServerResponse;

    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      const fixed = rewriteHeaders({ [name]: value as string | string[] }, base, null);
      return origSetHeader(name, fixed[name] as string | string[]);
    }) as typeof res.setHeader;

    res.writeHead = ((status: number, ...rest: unknown[]) => {
      const headersArg = rest.length && typeof rest[rest.length - 1] === 'object' ? rest[rest.length - 1] as OutgoingHttpHeaders : undefined;
      const message = typeof rest[0] === 'string' ? rest[0] : undefined;
      // A compressed answer already has the base path in it.
      const encoded = headersArg && headerValue(headersArg, 'content-encoding') !== undefined;
      kind = encoded ? null : kindOf((headersArg ? headerValue(headersArg, 'content-type') : undefined) ?? res.getHeader('content-type'));
      if (kind) res.removeHeader('content-length');
      const headers = headersArg && !Array.isArray(headersArg) ? rewriteHeaders(headersArg, base, kind) : headersArg;
      return message !== undefined ? origWriteHead(status, message, headers) : origWriteHead(status, headers);
    }) as typeof res.writeHead;

    const collect = (chunk: unknown, encoding?: unknown) => {
      if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8'));
    };
    const pending = () => kind ?? (res.headersSent ? null : kindOf(res.getHeader('content-type')));

    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (!pending()) return origWrite(chunk, ...rest);
      collect(chunk, rest[0]);
      const cb = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
      cb?.();
      return true;
    }) as typeof res.write;

    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      const k = pending();
      if (!k) return origEnd(chunk, ...rest);
      collect(chunk, rest[0]);
      const text = Buffer.concat(chunks).toString('utf8');
      const out = k === 'json' ? rewriteJson(text, base) : rewriteDocument(text, base);
      if (!res.headersSent) res.removeHeader('content-length');
      const cb = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
      return origEnd(out, 'utf8', cb);
    }) as typeof res.end;

    return handler(req, res);
  };
}
