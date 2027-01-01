// Who is a fleet admin on a portal pointed at a factory (docs/guided-setup.md, "Fleet admin check").
// A fleet admin is a person the factory treats as an admin, or a person named in PORTAL_FLEET_ADMINS.
// The factory is asked with the signed-in person's own factory authorization. A read wakes no agent.
// Tokens are never logged and never written to disk.

import type { FactoryGrant, PortalSession, Renewed, SessionStore } from '../session.ts';
import { renewFactoryGrant } from '../setup/factory-client.ts';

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

/** How long a request waits for the factory's answer. The factory call itself goes on, and its answer is kept. */
export const FLEET_ADMIN_WAIT_MS = 2_500;
/** How long an unanswered check counts as unanswered before the factory is asked again. */
export const FLEET_ADMIN_FAILURE_MS = 5_000;

/**
 * Whether someone is a fleet admin, as far as the factory says. `ended`: it does not accept their sign-in any more.
 * `unknown`: it could not say. Neither is an admin, and neither may be told that they are none.
 */
export type AdminStanding = 'admin' | 'no' | 'ended' | 'unknown';

export interface FactoryAdminCheckOptions {
  factoryUrl: string;
  sessions: SessionStore;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cacheMs?: number;
  waitMs?: number;
}

export class FactoryAdminCheck {
  private readonly apiOrigin: string;
  private readonly sessions: SessionStore;
  private readonly named: Set<string> | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly waitMs: number;
  /** One factory check at a time for a session, shared by every request that needs it. */
  private readonly asking = new Map<string, Promise<{ status: number; body: unknown } | null>>();
  private readonly cache = new Map<string, { standing: AdminStanding; until: number }>();

  constructor(opts: FactoryAdminCheckOptions) {
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.sessions = opts.sessions;
    this.named = namedFleetAdmins(opts.env ?? process.env);
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.cacheMs = opts.cacheMs ?? FLEET_ADMIN_CACHE_MS;
    this.waitMs = opts.waitMs ?? FLEET_ADMIN_WAIT_MS;
  }

  /** Whether the signed-in person of this session is a fleet admin. Fails closed. */
  async isAdmin(session: PortalSession | null): Promise<boolean> {
    return await this.standing(session) === 'admin';
  }

  async standing(session: PortalSession | null): Promise<AdminStanding> {
    if (!session) return 'no';
    if (this.named) return this.named.has(session.principal) ? 'admin' : 'no';
    const hit = this.cache.get(session.id);
    if (hit && hit.until > this.now()) return hit.standing;
    const grant = session.factoryGrant;
    if (!grant) return 'no';
    const answer = await this.ask(session, grant);
    if (this.cache.size > 1000) this.prune();
    if (answer?.status === 200) return whoamiIsFactoryAdmin(answer.body) ? 'admin' : 'no';
    // No answer in time: not known, and the next requests do not each wait for it too. An answer that comes later
    // replaces this. A refusal is not kept, so the next request asks again.
    if (!answer) this.cache.set(session.id, { standing: 'unknown', until: this.now() + FLEET_ADMIN_FAILURE_MS });
    return answer?.status === 401 || answer?.status === 403 ? 'ended' : 'unknown';
  }

  /** The factory's answer, or null when there is none within the wait. */
  private async ask(session: PortalSession, grant: FactoryGrant): Promise<{ status: number; body: unknown } | null> {
    let asked = this.asking.get(session.id);
    if (!asked) {
      asked = this.whoami(session, grant).then((answer) => {
        if (answer?.status === 200) this.cache.set(session.id, { standing: whoamiIsFactoryAdmin(answer.body) ? 'admin' : 'no', until: this.now() + this.cacheMs });
        return answer;
      }).finally(() => { this.asking.delete(session.id); });
      this.asking.set(session.id, asked);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([asked, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.waitMs); })]);
    } finally {
      clearTimeout(timer);
    }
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
    const answer = await this.ask(session, grant);
    if (!answer) return 'unknown';
    if (answer.status === 401 || answer.status === 403) return 'ended';
    if (answer.status !== 200) return 'unknown';
    const body = rec(answer.body);
    const actor = [body.actor, body.principal].find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim();
    if (actor !== session.principal) { this.cache.delete(session.id); return 'ended'; }
    return 'same';
  }

  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.cache) if (v.until <= t) this.cache.delete(k);
  }

  /** Shared with every other factory call of the session, so one refresh token is never sent twice. */
  private renew(session: PortalSession, grant: FactoryGrant): Promise<Renewed> {
    return renewFactoryGrant({ sessions: this.sessions, fetch: this.fetchImpl, timeoutMs: this.timeoutMs, now: this.now }, session.id, grant);
  }

  private async whoami(session: PortalSession, grant: FactoryGrant): Promise<{ status: number; body: unknown } | null> {
    let g = session.factoryGrant ?? grant;
    let refused = !g.refreshToken;
    // While the factory restarts it may not renew a sign-in that it still keeps. That does not end the sign-in, and the
    // expired token is not tried: its refusal would say nothing.
    if (!refused && g.expiresAt && g.expiresAt <= this.now() + 5_000) {
      const next = await this.renew(session, g);
      if (next === 'unknown') return null;
      if (next === 'refused') refused = true; else g = next;
    }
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
    if (res?.status === 401 && !refused) {
      const next = await this.renew(session, g);
      if (next === 'unknown') return null;
      if (next !== 'refused') res = await ask(next.accessToken);
    }
    if (!res) return null;
    if (res.status !== 200) return { status: res.status, body: null };
    // A page of something in front of the factory is no answer of the factory.
    return res.body && typeof res.body === 'object' ? res : null;
  }
}
