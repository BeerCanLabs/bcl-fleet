// Calls to the factory API as the signed-in person, shared by everything in the portal that makes them.
// A session's refresh token is used by one refresh at a time: factories replace it on use, so two at once would
// sign the person out (docs/flow-handoff.md, section 6).

import type { FactoryGrant, SessionStore } from '../session.ts';

/** An object to read fields from; anything else reads as empty. */
export const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

export interface FactoryAnswer { status: number; body: unknown }
/** No answer. `sent: false` means the factory certainly never received the request. */
export interface NoFactoryAnswer { status: 0; sent: boolean }

export interface FactoryClientOptions {
  factoryUrl: string;
  sessions: SessionStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** The portal's own token for reading runs when nobody is signed in (docs/flow-handoff.md, section 7). */
  serviceToken?: () => string | undefined;
}

/**
 * `refused`: the factory does not renew this sign-in any more. `unknown`: it could not say, such as while it restarts; the
 * sign-in is kept there, so the same renewal can work in a moment.
 */
export type Renewed = FactoryGrant | 'refused' | 'unknown';

const refreshing = new WeakMap<SessionStore, Map<string, Promise<Renewed>>>();

/**
 * A fresh grant for the session, or null when it cannot be refreshed. `used` is the grant that expired or was
 * refused: when the session already holds a newer one, that one is returned and nothing is refreshed.
 */
export async function refreshFactoryGrant(o: Omit<FactoryClientOptions, 'factoryUrl'>, sessionId: string, used: FactoryGrant): Promise<FactoryGrant | null> {
  const got = await renewFactoryGrant(o, sessionId, used);
  return typeof got === 'string' ? null : got;
}

/** The same, and why not when it cannot be refreshed. */
export async function renewFactoryGrant(o: Omit<FactoryClientOptions, 'factoryUrl'>, sessionId: string, used: FactoryGrant): Promise<Renewed> {
  let mine = refreshing.get(o.sessions);
  if (!mine) refreshing.set(o.sessions, mine = new Map());
  const going = mine.get(sessionId);
  if (going) return going;
  const held = o.sessions.get(sessionId)?.factoryGrant;
  if (held && held.accessToken !== used.accessToken) return held;
  const job = requestGrant(o, sessionId, held ?? used).finally(() => mine.delete(sessionId));
  mine.set(sessionId, job);
  return job;
}

async function requestGrant(o: Omit<FactoryClientOptions, 'factoryUrl'>, sessionId: string, grant: FactoryGrant): Promise<Renewed> {
  if (!grant.refreshToken) return 'refused';
  try {
    const res = await (o.fetch ?? globalThis.fetch)(grant.tokenEndpoint, {
      method: 'POST',
      redirect: 'manual', // never follow a redirect with a refresh token
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: grant.refreshToken, client_id: grant.clientId, resource: grant.resource,
      }).toString(),
      signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
    });
    const b = await res.json().catch(() => null) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null;
    if (res.status === 400 || res.status === 401) return 'refused';
    if (res.status !== 200 || typeof b?.access_token !== 'string') return 'unknown';
    const next: FactoryGrant = {
      ...grant,
      accessToken: b.access_token,
      ...(typeof b.refresh_token === 'string' ? { refreshToken: b.refresh_token } : {}),
      ...(typeof b.expires_in === 'number' ? { expiresAt: (o.now ?? Date.now)() + b.expires_in * 1000 } : {}),
    };
    const session = o.sessions.get(sessionId);
    if (session) session.factoryGrant = next;
    return next;
  } catch {
    return 'unknown';
  }
}

/** Connection errors raised before a request can be sent. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** Send one request to the factory with a bearer token. */
export async function sendToFactory(o: Pick<FactoryClientOptions, 'factoryUrl' | 'fetch' | 'timeoutMs'>, token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}):
  Promise<FactoryAnswer | NoFactoryAnswer> {
  try {
    const res = await (o.fetch ?? globalThis.fetch)(new URL(o.factoryUrl).origin + path, {
      method,
      headers: { ...headers, authorization: 'Bearer ' + token, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, body: parsed };
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code ?? '';
    return { status: 0, sent: !NEVER_SENT.has(code) };
  }
}

export class FactoryClient {
  private readonly o: FactoryClientOptions;
  constructor(o: FactoryClientOptions) { this.o = o; }

  grant(sessionId: string): FactoryGrant | undefined {
    return sessionId ? this.o.sessions.get(sessionId)?.factoryGrant : undefined;
  }

  /** The grant a read uses: the person's, or the service token's for the reconciler. */
  readerGrant(auth: { sessionId: string; service?: true }): FactoryGrant | undefined {
    if (!auth.service) return this.grant(auth.sessionId);
    const token = this.o.serviceToken?.();
    return token ? { accessToken: token, clientId: '', tokenEndpoint: '', resource: '' } : undefined;
  }

  /** Call the factory as the session's person, refreshing an expired or refused token once. */
  async send(sessionId: string, grant: FactoryGrant, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<FactoryAnswer | NoFactoryAnswer> {
    let g = this.grant(sessionId) ?? grant;
    if (g.expiresAt && g.expiresAt <= (this.o.now ?? Date.now)() + 5_000) g = (await refreshFactoryGrant(this.o, sessionId, g)) ?? g;
    const first = await sendToFactory(this.o, g.accessToken, method, path, body, headers);
    if (first.status !== 401) return first;
    const next = await refreshFactoryGrant(this.o, sessionId, g);
    return next ? sendToFactory(this.o, next.accessToken, method, path, body, headers) : first;
  }

  /** The same, for reads: null when there is no answer. */
  async read(sessionId: string, grant: FactoryGrant, path: string): Promise<FactoryAnswer | null> {
    const res = await this.send(sessionId, grant, 'GET', path);
    return res.status === 0 ? null : res as FactoryAnswer;
  }
}
