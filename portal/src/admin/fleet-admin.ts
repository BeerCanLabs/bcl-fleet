// Who is a fleet admin on a portal pointed at a factory (docs/guided-setup.md, "Fleet admin check").
// A fleet admin is a person the factory treats as an admin, or a person named in PORTAL_FLEET_ADMINS.
// The factory is asked with the signed-in person's own factory authorization. A read wakes no agent.
// Tokens are never logged and never written to disk.

import type { FactoryGrant, PortalSession, SessionStore } from '../session.ts';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** The privilege that, on the factory, only the admin role holds: registering an agent. */
export const FLEET_ADMIN_PRIVILEGE = 'registry.register';

/** How long a whoami answer is kept for one portal session. */
export const FLEET_ADMIN_CACHE_MS = 60_000;

/** Factory identities named by PORTAL_FLEET_ADMINS, or null when it is not set. */
export function namedFleetAdmins(env: Record<string, string | undefined>): Set<string> | null {
  const raw = env.PORTAL_FLEET_ADMINS?.trim();
  if (!raw) return null;
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

/**
 * Whether a whoami answer says the person is a factory admin.
 * - privileges.fleet includes registry.register: yes;
 * - privileges.fleet is a list without it: no;
 * - no privileges list: roles includes admin;
 * - anything else: no.
 */
export function whoamiIsFactoryAdmin(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const o = rec(body);
  const fleet = rec(o.privileges).fleet;
  if (Array.isArray(fleet)) return fleet.includes(FLEET_ADMIN_PRIVILEGE);
  if (Array.isArray(o.roles)) return o.roles.includes('admin');
  return false;
}

export interface FactoryAdminCheckOptions {
  factoryUrl: string;
  sessions: SessionStore;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cacheMs?: number;
}

export class FactoryAdminCheck {
  private readonly apiOrigin: string;
  private readonly sessions: SessionStore;
  private readonly named: Set<string> | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly cache = new Map<string, { admin: boolean; until: number }>();

  constructor(opts: FactoryAdminCheckOptions) {
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.sessions = opts.sessions;
    this.named = namedFleetAdmins(opts.env ?? process.env);
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.cacheMs = opts.cacheMs ?? FLEET_ADMIN_CACHE_MS;
  }

  /** Whether the signed-in person of this session is a fleet admin. Fails closed. */
  async isAdmin(session: PortalSession | null): Promise<boolean> {
    if (!session) return false;
    if (this.named) return this.named.has(session.principal);
    const hit = this.cache.get(session.id);
    if (hit && hit.until > this.now()) return hit.admin;
    const grant = session.factoryGrant;
    if (!grant) return false;
    const answer = await this.whoami(session, grant);
    if (!answer || answer.status !== 200) return false; // unreachable or refused: not cached, so the next request asks again
    const admin = whoamiIsFactoryAdmin(answer.body);
    this.cache.set(session.id, { admin, until: this.now() + this.cacheMs });
    if (this.cache.size > 1000) this.prune();
    return admin;
  }

  /**
   * Asks the factory again who the person is, before a decision or an admin change is taken in their name.
   * - `same`: the factory still knows them as this person. Whether they are a fleet admin is taken from this answer.
   * - `ended`: the factory no longer accepts their sign-in, or knows them as someone else.
   * - `unknown`: the factory could not be asked.
   */
  async confirm(session: PortalSession): Promise<'same' | 'ended' | 'unknown'> {
    this.cache.delete(session.id);
    const grant = session.factoryGrant;
    if (!grant) return 'ended';
    const answer = await this.whoami(session, grant);
    if (!answer) return 'unknown';
    if (answer.status === 401 || answer.status === 403) return 'ended';
    if (answer.status !== 200) return 'unknown';
    const body = rec(answer.body);
    const actor = [body.actor, body.principal].find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim();
    if (actor !== session.principal) return 'ended';
    this.cache.set(session.id, { admin: whoamiIsFactoryAdmin(answer.body), until: this.now() + this.cacheMs });
    return 'same';
  }

  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.cache) if (v.until <= t) this.cache.delete(k);
  }

  private async refresh(session: PortalSession, grant: FactoryGrant): Promise<FactoryGrant | null> {
    if (!grant.refreshToken) return null;
    try {
      const res = await this.fetchImpl(grant.tokenEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a refresh token
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken,
          client_id: grant.clientId,
          resource: grant.resource,
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const b = rec(await res.json().catch(() => null));
      if (res.status !== 200 || typeof b.access_token !== 'string') return null;
      const next: FactoryGrant = {
        ...grant,
        accessToken: b.access_token,
        ...(typeof b.refresh_token === 'string' ? { refreshToken: b.refresh_token } : {}),
        ...(typeof b.expires_in === 'number' ? { expiresAt: this.now() + b.expires_in * 1000 } : {}),
      };
      const s = this.sessions.get(session.id);
      if (s) s.factoryGrant = next;
      return next;
    } catch {
      return null;
    }
  }

  private async whoami(session: PortalSession, grant: FactoryGrant): Promise<{ status: number; body: unknown } | null> {
    let g = session.factoryGrant ?? grant;
    if (g.expiresAt && g.expiresAt <= this.now() + 5_000) g = (await this.refresh(session, g)) ?? g;
    const ask = async (token: string) => {
      try {
        const res = await this.fetchImpl(this.apiOrigin + '/api/v1/whoami', {
          method: 'GET',
          headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        return { status: res.status, body: await res.json().catch(() => null) as unknown };
      } catch {
        return null;
      }
    };
    let res = await ask(g.accessToken);
    if (res && res.status === 401 && g.refreshToken) {
      const next = await this.refresh(session, g);
      if (next) res = await ask(next.accessToken);
    }
    if (!res || res.status !== 200) return res && res.status !== 200 ? { status: res.status, body: null } : null;
    return res;
  }
}
