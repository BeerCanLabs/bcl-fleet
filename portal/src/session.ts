// Harness-neutral portal session. The person is verified by the factory sign-in (factory-signin.ts); this store keeps the signed-in
// principal on the server and hands the browser only an opaque cookie. Session ids are never logged.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE = 'portal_session';

/**
 * The signed-in person's own factory authorization, kept on the server for the life of the portal session
 * (docs/flow-handoff.md). Used to start Flo in the factory as that person. Never sent to the browser, never
 * written to disk, never logged.
 */
export interface FactoryGrant {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms when the access token expires, when the factory said. */
  expiresAt?: number;
  clientId: string;
  tokenEndpoint: string;
  resource: string;
}

export interface PortalSession {
  id: string;
  principal: string;
  createdAt: string;
  factoryGrant?: FactoryGrant;
}

export interface SessionStore {
  create(principal: string, factoryGrant?: FactoryGrant): PortalSession;
  /** The session, or null when there is none or it has ended. Reading it does not keep it alive. */
  get(id: string): PortalSession | null;
  delete(id: string): void;
  /** Records that the person used the session, which starts its idle time again. */
  touch?(id: string): void;
  /** As `get`, for the person's browser: a session that only their AI still uses has ended there. */
  forBrowser?(id: string): PortalSession | null;
  /** Keeps a session past its idle time until then, for the person's AI (ai-access.ts); 0 lets go. Never past its longest time. */
  hold?(id: string, until: number): void;
  /** When the session ends whatever anyone does. */
  endsAt?(id: string): number;
}

export interface SessionLimits {
  /** A session nobody used for this long ends. */
  idleMs: number;
  /** A session ends this long after sign-in, however much it is used. */
  absoluteMs: number;
  /** The most sessions kept at once. */
  max: number;
  /** The most sessions one person keeps at once. */
  maxPerPerson: number;
}

const MINUTE = 60_000;
export const SESSION_LIMITS: SessionLimits = { idleMs: 60 * MINUTE, absoluteMs: 12 * 60 * MINUTE, max: 5_000, maxPerPerson: 10 };

export class SessionSettingsError extends Error {}

/** PORTAL_SESSION_IDLE_MINUTES, PORTAL_SESSION_MAX_HOURS and PORTAL_SESSION_LIMIT, over the defaults. */
export function sessionLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLimits {
  const read = (name: string, unit: number, fallback: number, whole = false): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw new SessionSettingsError(`${name} must be a number above zero`);
    return n * unit;
  };
  const limits: SessionLimits = {
    ...SESSION_LIMITS,
    idleMs: read('PORTAL_SESSION_IDLE_MINUTES', MINUTE, SESSION_LIMITS.idleMs),
    absoluteMs: read('PORTAL_SESSION_MAX_HOURS', 60 * MINUTE, SESSION_LIMITS.absoluteMs),
    max: read('PORTAL_SESSION_LIMIT', 1, SESSION_LIMITS.max, true),
  };
  return limits;
}

export class MemorySessionStore implements SessionStore {
  private sessions = new Map<string, { session: PortalSession; startedAt: number; usedAt: number; heldUntil?: number }>();
  private readonly limits: SessionLimits;
  private readonly now: () => number;
  private sweptAt = 0;
  /** Called with each session the store ended itself: it ran out, or made room for a newer one. */
  onEnd?: (session: PortalSession) => void;

  constructor(opts: Partial<SessionLimits> & { now?: () => number } = {}) {
    const { now, ...limits } = opts;
    this.limits = { ...SESSION_LIMITS, ...limits };
    this.now = now ?? Date.now;
  }

  get size(): number { return this.sessions.size; }

  private idle(entry: { usedAt: number }): boolean { return this.now() - entry.usedAt >= this.limits.idleMs; }

  private ended(entry: { startedAt: number; usedAt: number; heldUntil?: number }): boolean {
    const now = this.now();
    return (this.idle(entry) && now >= (entry.heldUntil ?? 0)) || now - entry.startedAt >= this.limits.absoluteMs;
  }

  private end(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.sessions.delete(id);
    this.onEnd?.(entry.session);
  }

  private sweep(): void {
    this.sweptAt = this.now();
    for (const [id, entry] of this.sessions) if (this.ended(entry)) this.end(id);
  }

  create(principal: string, factoryGrant?: FactoryGrant): PortalSession {
    this.sweep();
    const byUse = [...this.sessions.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
    const own = byUse.filter(([, e]) => e.session.principal === principal);
    for (const [id] of own.slice(0, Math.max(0, own.length - this.limits.maxPerPerson + 1))) this.end(id);
    for (const [id] of byUse) {
      if (this.sessions.size < this.limits.max) break;
      this.end(id);
    }
    const at = this.now();
    const session: PortalSession = { id: randomUUID(), principal, createdAt: new Date(at).toISOString(), ...(factoryGrant ? { factoryGrant } : {}) };
    this.sessions.set(session.id, { session, startedAt: at, usedAt: at });
    return session;
  }

  get(id: string): PortalSession | null {
    // Sessions nobody comes back to are dropped too, so their factory authorization does not stay in memory.
    if (this.now() - this.sweptAt >= MINUTE) this.sweep();
    const entry = this.sessions.get(id);
    if (!entry) return null;
    if (this.ended(entry)) { this.end(id); return null; }
    return entry.session;
  }

  forBrowser(id: string): PortalSession | null {
    const session = this.get(id);
    return session && !this.idle(this.sessions.get(id)!) ? session : null;
  }

  touch(id: string): void {
    const entry = this.sessions.get(id);
    if (entry && !this.ended(entry) && !this.idle(entry)) entry.usedAt = this.now();
  }

  hold(id: string, until: number): void {
    const entry = this.sessions.get(id);
    if (entry) entry.heldUntil = until;
  }

  endsAt(id: string): number {
    const entry = this.sessions.get(id);
    return entry ? entry.startedAt + this.limits.absoluteMs : 0;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }
}

export function cookieValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) {
      // A cookie value that is not valid percent-encoding was never set by the portal: treat it as no cookie,
      // not a server error (docs/guided-setup.md, "A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error").
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Requests of a person's AI, with the session it acts under. */
const aiSessions = new WeakMap<IncomingMessage, string>();

/** This request is the AI's of the person with this session. A cookie on it does not count. */
export function actUnder(req: IncomingMessage, sessionId: string): void { aiSessions.set(req, sessionId); }

export function sessionFromRequest(store: SessionStore, req: IncomingMessage): PortalSession | null {
  const under = aiSessions.get(req);
  if (under !== undefined) return store.get(under);
  const id = cookieValue(req, SESSION_COOKIE);
  if (!id) return null;
  return store.forBrowser ? store.forBrowser(id) : store.get(id);
}

export function sessionCookie(id: string, secure = false): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(id)}; HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}
