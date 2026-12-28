// Product Portal sign-in through the BCL Agent Factory (docs/portal-sign-in.md, #104).
// The portal is an OAuth 2.1 public client of the factory: authorization code + PKCE (S256).
// After the code exchange the portal asks the factory who signed in (GET /api/v1/whoami) and creates a
// portal session only for the actor the factory returns. The person's tokens are kept in memory with the portal session,
// never written to disk, sent to the browser or logged, and are revoked at the factory when the session ends.

import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FactoryGrant } from './session.ts';

export interface FactorySignInConfig {
  /** Factory URL people sign in through, for example https://factory-dashboard.example.com */
  factoryUrl: string;
  /**
   * Optional internal factory API address for the portal's own server calls (discovery, client registration,
   * code exchange, whoami). The browser is still sent to factoryUrl. Default: factoryUrl.
   */
  internalUrl?: string;
  /** The portal's own public URL, with its base path if any; the callback is <publicUrl>/auth/callback */
  publicUrl: string;
  /** Optional client id registered with the factory. Otherwise the portal registers itself once. */
  clientId?: string;
  /**
   * Optional OAuth scope to ask for. The factory-issued add-on client is first-party and asks for `admin`, so the
   * person keeps their own grants (the factory's AS5). Without it the factory gives its default, below admin.
   */
  scope?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Endpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  resource: string;
  /** Where tokens are revoked (RFC 7009), when the factory says it can. */
  revocationEndpoint?: string;
  /** The factory's own auth hostname origin, when its discovery names one apart from the factory origins. */
  authOrigin?: string;
}

/** A sign-in that waits for its callback. The browser holds it, sealed; the portal keeps nothing for it. */
interface Pending {
  state: string;
  verifier: string;
  returnTo: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
/** A longer return address goes to the start page instead, so the sign-in cookie stays well under browsers' limit. */
const MAX_RETURN_TO = 1_000;
/** Finished sign-ins remembered so that one is not used twice. The factory also takes each code only once. */
const MAX_FINISHED = 5_000;
export const LOGIN_COOKIE = 'portal_login';

const b64url = (b: Buffer) => b.toString('base64url');
const random = (n = 32) => b64url(randomBytes(n));

function originOf(raw: string): string {
  const u = new URL(raw);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('URL must be http or https');
  return u.origin;
}

/** Origin plus path, without a trailing slash: https://factory.example/fleet */
function baseOf(raw: string): string {
  const u = new URL(raw);
  originOf(raw);
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/** Moves a URL from one origin to another when it is on the first one. */
function onOrigin(raw: string, from: string, to: string): string {
  if (from === to) return raw;
  try {
    const u = new URL(raw);
    if (u.origin !== from) return raw;
    // A bare origin ("https://factory.example") stays bare, so a path added after it is not doubled.
    const path = u.pathname === '/' && !/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\//i.test(raw) ? '' : u.pathname;
    return to + path + u.search + u.hash;
  } catch {
    return raw;
  }
}

async function getJson(fetchImpl: typeof fetch, url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export class FactorySignIn {
  /** The factory people sign in through (public). */
  readonly factoryOrigin: string;
  /** Where the portal's own server calls to the factory go: the internal address when given, else factoryOrigin. */
  readonly apiOrigin: string;
  readonly publicOrigin: string;
  /** The portal's public URL with its base path, for example https://factory.example/fleet */
  readonly publicBase: string;
  readonly redirectUri: string;
  readonly secureCookies: boolean;
  private fetchImpl: typeof fetch;
  private now: () => number;
  private configuredClientId?: string;
  private scope?: string;
  private clientId?: string;
  private endpoints?: Promise<Endpoints>;
  /** Seals waiting sign-ins. Made at start, so a sign-in begun before a restart starts over. */
  private readonly key = randomBytes(32);
  private finished = new Map<string, number>();

  constructor(config: FactorySignInConfig) {
    this.factoryOrigin = originOf(config.factoryUrl);
    this.apiOrigin = config.internalUrl?.trim() ? originOf(config.internalUrl.trim()) : this.factoryOrigin;
    this.publicOrigin = originOf(config.publicUrl);
    this.publicBase = baseOf(config.publicUrl);
    this.redirectUri = this.publicBase + '/auth/callback';
    this.secureCookies = this.publicOrigin.startsWith('https:');
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.now = config.now ?? Date.now;
    this.configuredClientId = config.clientId?.trim() || undefined;
    this.scope = config.scope?.trim() || undefined;
  }

  private discover(): Promise<Endpoints> {
    this.endpoints ??= (async () => {
      // Server calls go to the internal address; the browser goes to the public one (docs/portal-sign-in.md,
      // "The Portal as a factory add-on service"). The issuer and resource are the factory's own values.
      const pr = await getJson(this.fetchImpl, this.apiOrigin + '/.well-known/oauth-protected-resource');
      const servers = Array.isArray(pr?.authorization_servers) ? pr!.authorization_servers : [];
      const hint = (str(servers[0]) ?? this.factoryOrigin).replace(/\/$/, '');
      // The authorization server may sit on the factory's own auth hostname. The portal's server calls to it go to
      // the internal address too (the auth host is served by the same control plane); the browser keeps the
      // public auth host.
      let authOrigin: string | undefined;
      try { authOrigin = originOf(hint); } catch { authOrigin = undefined; }
      const auth = authOrigin && authOrigin !== this.factoryOrigin && authOrigin !== this.apiOrigin ? authOrigin : undefined;
      const toApi = (u: string) => {
        const moved = onOrigin(u, this.factoryOrigin, this.apiOrigin);
        return auth && this.apiOrigin !== this.factoryOrigin ? onOrigin(moved, auth, this.apiOrigin) : moved;
      };
      const toBrowser = (u: string) => onOrigin(u, this.apiOrigin, auth ?? this.factoryOrigin);
      const meta = await getJson(this.fetchImpl, toApi(hint) + '/.well-known/oauth-authorization-server')
        ?? await getJson(this.fetchImpl, toApi(hint) + '/.well-known/openid-configuration');
      const issuer = (str(meta?.issuer) ?? hint).replace(/\/$/, '');
      const authorizationEndpoint = str(meta?.authorization_endpoint);
      const tokenEndpoint = str(meta?.token_endpoint);
      if (!authorizationEndpoint || !tokenEndpoint) throw new Error('factory sign-in could not be discovered');
      const ep: Endpoints = {
        issuer,
        authorizationEndpoint: toBrowser(authorizationEndpoint),
        tokenEndpoint: toApi(tokenEndpoint),
        registrationEndpoint: toApi(str(meta?.registration_endpoint) ?? issuer + '/api/v1/auth/register'),
        resource: str(pr?.resource) ?? issuer + '/api',
        ...(auth ? { authOrigin: auth } : {}),
      };
      // An address off the factory is not used: signing out then only ends the portal session.
      const revoke = str(meta?.revocation_endpoint);
      if (revoke && this.onFactory(toApi(revoke), auth)) ep.revocationEndpoint = toApi(revoke);
      // The portal sends codes, verifiers and tokens, and the browser, only to the factory itself: an endpoint or
      // resource that discovery names on any other origin is refused. The auth hostname counts as the factory because
      // the factory's own discovery, read from the factory, names it as its authorization server.
      for (const u of [ep.authorizationEndpoint, ep.tokenEndpoint, ep.registrationEndpoint, ep.resource]) {
        if (!this.onFactory(u, auth)) throw new Error('factory sign-in named an address that is not the factory');
      }
      return ep;
    })().catch((err) => { this.endpoints = undefined; throw err; });
    return this.endpoints;
  }

  /** Whether a URL is on the factory's public or internal origin, or the auth hostname its discovery named. */
  private onFactory(raw: string, authOrigin?: string): boolean {
    try {
      const o = new URL(raw).origin;
      return o === this.factoryOrigin || o === this.apiOrigin || (authOrigin !== undefined && o === authOrigin);
    } catch {
      return false;
    }
  }

  private async client(ep: Endpoints): Promise<string> {
    if (this.configuredClientId) return this.configuredClientId;
    if (this.clientId) return this.clientId;
    const res = await this.fetchImpl(ep.registrationEndpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'BCL Fleet Product Portal',
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json().catch(() => null) as Record<string, unknown> | null;
    const id = str(body?.client_id);
    if (!res.ok || !id) throw new Error('the factory refused client registration');
    this.clientId = id;
    return id;
  }

  private seal(p: Pending): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const text = Buffer.concat([cipher.update(JSON.stringify(p), 'utf8'), cipher.final()]);
    return b64url(Buffer.concat([iv, cipher.getAuthTag(), text]));
  }

  /** The sign-in a cookie holds, or null when this portal did not make the cookie or it has run out. */
  private unseal(cookie: string | null): Pending | null {
    if (!cookie || cookie.length > 8_000) return null;
    try {
      const raw = Buffer.from(cookie, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(raw.subarray(12, 28));
      const p = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as Pending;
      return p.expiresAt > this.now() ? p : null;
    } catch {
      return null;
    }
  }

  /** Marks a sign-in finished. False when it already was. */
  private finishOnce(p: Pending): boolean {
    const now = this.now();
    for (const [state, until] of this.finished) {
      if (until > now && this.finished.size < MAX_FINISHED) break;
      this.finished.delete(state);
    }
    if (this.finished.has(p.state)) return false;
    this.finished.set(p.state, p.expiresAt);
    return true;
  }

  /**
   * Begin a sign-in: returns the factory URL to send the browser to and the value of the cookie that holds the waiting
   * sign-in. Nothing is kept here, so starting many sign-ins cannot push out someone else's.
   */
  async start(returnTo: string): Promise<{ location: string; browser: string }> {
    const ep = await this.discover();
    const clientId = await this.client(ep);
    const state = random();
    const verifier = random(48);
    const browser = this.seal({
      state,
      verifier,
      returnTo: returnTo.length > MAX_RETURN_TO ? '/ui/setup' : returnTo,
      expiresAt: this.now() + PENDING_TTL_MS,
    });
    const u = new URL(ep.authorizationEndpoint);
    u.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: this.redirectUri,
      state,
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      resource: ep.resource,
      ...(this.scope ? { scope: this.scope } : {}),
    }).toString();
    return { location: u.toString(), browser };
  }

  /**
   * Finish a sign-in. Returns the verified factory actor and where to go next, or null when the answer
   * is not a sign-in this browser started or the factory does not confirm the person.
   */
  async finish(params: URLSearchParams, browserCookie: string | null): Promise<{ actor: string; returnTo: string; grant?: FactoryGrant } | null> {
    // Only the browser that started this sign-in holds its cookie, so a callback from another browser gets nowhere and
    // changes nothing for the person who started it.
    const pending = this.unseal(browserCookie);
    const state = Buffer.from(params.get('state') ?? '');
    const expected = Buffer.from(pending?.state ?? '');
    if (!pending || state.length !== expected.length || !timingSafeEqual(state, expected)) return null;
    if (!this.finishOnce(pending)) return null; // one use only
    if (params.get('error')) return null;
    const code = params.get('code') ?? '';
    if (!code) return null;
    try {
      const ep = await this.discover();
      const clientId = await this.client(ep);
      const tokenRes = await this.fetchImpl(ep.tokenEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a code and verifier
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          redirect_uri: this.redirectUri,
          code_verifier: pending.verifier,
          resource: ep.resource,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const tb = ((await tokenRes.json().catch(() => null)) as Record<string, unknown> | null);
      const token = str(tb?.access_token);
      if (tokenRes.status !== 200 || !token) return null;
      // whoami lives on the factory API; the resource names it (<issuer>/api). Try the resource origin, then the factory URL.
      const actor = await this.whoami(token, ep.resource, ep.authOrigin);
      if (!actor) return null;
      // Keep the person's factory authorization for the portal session, so the portal can start Flo as them.
      const refresh = str(tb?.refresh_token);
      const expiresIn = typeof tb?.expires_in === 'number' ? tb.expires_in : undefined;
      const grant: FactoryGrant = {
        accessToken: token,
        ...(refresh ? { refreshToken: refresh } : {}),
        ...(expiresIn ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
        clientId: await this.client(ep),
        tokenEndpoint: ep.tokenEndpoint,
        resource: ep.resource,
      };
      return { actor, returnTo: pending.returnTo, grant };
    } catch {
      return null;
    }
  }

  private async whoami(token: string, resource: string, authOrigin?: string): Promise<string | null> {
    // Only the factory's own addresses: a resource on any other origin is not asked (and discovery refuses it).
    const toApi = (u: string) => {
      const moved = onOrigin(u, this.factoryOrigin, this.apiOrigin);
      return authOrigin && this.apiOrigin !== this.factoryOrigin ? onOrigin(moved, authOrigin, this.apiOrigin) : moved;
    };
    const fromResource = this.onFactory(resource, authOrigin) ? [toApi(originOf(resource))] : [];
    const bases = [...new Set([...fromResource, this.apiOrigin])];
    for (const base of bases) {
      let res: Response;
      try {
        res = await this.fetchImpl(base + '/api/v1/whoami', {
          method: 'GET',
          headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        continue;
      }
      if (res.status === 404) continue;
      if (res.status !== 200) return null;
      const body = await res.json().catch(() => null) as Record<string, unknown> | null;
      const actor = str(body?.actor) ?? str(body?.principal);
      return actor && actor.trim() && !/\[bot\]$/i.test(actor.trim()) ? actor.trim() : null;
    }
    return null;
  }

  /**
   * Asks the factory to revoke a person's tokens, when it can. The portal session has ended by then, so a factory that
   * cannot be reached changes nothing for the portal; the tokens then run out on their own.
   */
  async revoke(grant: FactoryGrant): Promise<boolean> {
    try {
      const { revocationEndpoint } = await this.discover();
      if (!revocationEndpoint) return false;
      const tokens = [...(grant.refreshToken ? [['refresh_token', grant.refreshToken]] : []), ['access_token', grant.accessToken]] as Array<[string, string]>;
      const answers = await Promise.all(tokens.map(([hint, token]) => this.fetchImpl(revocationEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a token
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: grant.clientId }).toString(),
        signal: AbortSignal.timeout(5_000),
      })));
      return answers.every((a) => a.status === 200);
    } catch {
      return false;
    }
  }

  loginCookie(browser: string): string {
    return LOGIN_COOKIE + '=' + encodeURIComponent(browser) + '; HttpOnly; SameSite=Lax; Path=/auth' + (this.secureCookies ? '; Secure' : '') + '; Max-Age=' + PENDING_TTL_MS / 1000;
  }

  clearLoginCookie(): string {
    return LOGIN_COOKIE + '=; HttpOnly; SameSite=Lax; Path=/auth' + (this.secureCookies ? '; Secure' : '') + '; Max-Age=0';
  }
}

/**
 * A fetch that sends requests for the public factory address to its internal address instead, for the portal's
 * own server calls on a factory-hosted portal (FACTORY_URL). Other requests are unchanged.
 */
export function internalFactoryFetch(fetchImpl: typeof fetch, publicUrl: string, internalUrl: string): typeof fetch {
  const from = originOf(publicUrl);
  const to = originOf(internalUrl);
  if (from === to) return fetchImpl;
  return ((input: string | URL | Request, init?: RequestInit) => {
    if (typeof input === 'string' || input instanceof URL) return fetchImpl(onOrigin(String(input), from, to), init);
    const moved = onOrigin(input.url, from, to);
    return fetchImpl(moved === input.url ? input : new Request(moved, input), init);
  }) as typeof fetch;
}

/** Reads the sign-in settings for a deployed portal. Null when the factory or the portal URL is not configured. */
export function factorySignInFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): FactorySignIn | null {
  const factoryUrl = env.PORTAL_FACTORY_URL?.trim();
  const publicUrl = env.PORTAL_PUBLIC_URL?.trim();
  if (!factoryUrl || !publicUrl) return null;
  try {
    return new FactorySignIn({
      factoryUrl, publicUrl, clientId: env.PORTAL_FACTORY_CLIENT_ID, scope: env.PORTAL_FACTORY_SCOPE, fetch: fetchImpl,
      ...(env.PORTAL_FACTORY_INTERNAL_URL?.trim() ? { internalUrl: env.PORTAL_FACTORY_INTERNAL_URL.trim() } : {}),
    });
  } catch {
    return null;
  }
}

/** The development typed-name stub: only when asked for, and never when a factory is configured. */
export function devTypedLoginFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PORTAL_DEV_TYPED_LOGIN === '1' && !env.PORTAL_FACTORY_URL?.trim();
}
