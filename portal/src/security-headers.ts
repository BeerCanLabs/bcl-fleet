// Headers on every answer, and the same-origin check on every write (docs/portal-sign-in.md, "What the browser is told").

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { rewriteDocument } from './base-path.ts';

/** The scripts written inside a page. Data blocks (`type="application/json"`) and scripts from a file are not included. */
export function inlineScripts(page: string): string[] {
  return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
}

export interface HeaderOptions {
  /** The portal's own scripts, as written in its pages. Only these may run; a script that got into a page any other way may not. */
  scripts: string[];
  /** Scripts that are sent without the base path in them: the one in the pages the intent map skill draws. */
  scriptsAsTheyAre?: string[];
  basePath: string;
  /** Where a form may lead besides the portal: GitHub, for creating the fleet agents' apps. */
  formTargets: string[];
  /** The portal is reached over HTTPS. */
  https: boolean;
}

export function securityHeaders(o: HeaderOptions): Record<string, string> {
  // The scripts are hashed as the browser gets them, with the base path in their addresses.
  const hashes = [...new Set([...o.scripts.map((s) => rewriteDocument(s, o.basePath)), ...(o.scriptsAsTheyAre ?? [])])]
    .map((s) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`);
  return {
    'content-security-policy': [
      "default-src 'none'",
      `script-src 'self' ${hashes.join(' ')}`.trim(),
      // The pages and maps place their boxes with style attributes, which cannot be hashed.
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      `form-action ${["'self'", ...o.formTargets].join(' ')}`,
      "base-uri 'none'",
      "frame-ancestors 'self'",
    ].join('; '),
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cache-control': 'no-store',
    ...(o.https ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  };
}

/**
 * Whether a write came from the portal's own pages. A browser says where a request comes from in Origin, or in
 * Sec-Fetch-Site; a request with neither is not from a page (an agent, or a command-line tool), and a session cookie
 * is not sent with a cross-site write anyway (SameSite=Lax).
 */
export function sameOriginWrite(req: IncomingMessage, publicOrigin: string): boolean {
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    if (publicOrigin) return origin === publicOrigin;
    const host = req.headers.host ?? '';
    return host !== '' && (origin === `http://${host}` || origin === `https://${host}`);
  }
  if (site) return site === 'same-origin' || (site === 'none' && !origin);
  return !origin;
}
