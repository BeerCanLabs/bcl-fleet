// Harness-neutral portal session. The person is verified by the factory sign-in (factory-signin.ts); this store keeps the signed-in
// principal on the server and hands the browser only an opaque cookie. Session ids are never logged.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { refOf, type SignInFolder } from './sign-in-folder.ts';

export const SESSION_COOKIE = 'portal_session';

/**
 * The signed-in person's own factory authorization, kept on the server for the life of the portal session
 * (docs/flow-handoff.md). Used to start Flo in the factory as that person. Never sent to the browser, never
 * logged, and on disk only encrypted with a key that the disk does not hold (sign-in-folder.ts).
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

/**
 * `refused`: the factory does not renew this sign-in any more. `unknown`: it could not say, such as while it restarts; the
 * sign-in is kept there, so the same renewal can work in a moment.
 */
export type Renewed = FactoryGrant | 'refused' | 'unknown';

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
  /** False when its file in the data folder could not be deleted. */
  delete(id: string): boolean | void;
  /** A session of this person that is open now and holds a factory authorization, the one used last. It is not used by this. */
  signedIn?(principal: string): PortalSession | null;
  /** Records that the person used the session, which starts its idle time again. */
  touch?(id: string): void;
  /** As `get`, for the person's browser: a session that only their AI still uses has ended there. */
  forBrowser?(id: string): PortalSession | null;
  /** Keeps a session past its idle time until then, for the person's AI (ai-access.ts); 0 lets go. Never past its longest time. */
  hold?(id: string, until: number): void;
  /** When the session ends whatever anyone does. */
  endsAt?(id: string): number;
  /** It comes from before a restart, and the factory has not been asked about the person since. */
  unconfirmed?(id: string): boolean;
  confirmed?(id: string): void;
  /**
   * Renews the session's factory authorization with `ask`, so that no other portal on the same data folder does it at the
   * same time. `used` is the one that no longer works. Without it every caller renews for itself.
   */
  renewAlone?(id: string, used: FactoryGrant, ask: (grant: FactoryGrant) => Promise<Renewed>): Promise<Renewed>;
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

/** How often the person's last use is written down. */
const WRITE_USE_MS = MINUTE;
/** How long this portal relies on a session being in the folder before it looks again: another portal may have ended it. */
const LOOK_AGAIN_MS = 1_000;

interface Entry {
  session: PortalSession;
  ref: string;
  startedAt: number;
  usedAt: number;
  heldUntil?: number;
  /** It is in the folder, and was last seen there then. */
  kept?: { seenAt: number; usedAt: number };
  unconfirmed?: true;
}

/** Sessions in memory, and with `keep` also in a folder, from which a portal that started again takes them. */
export class MemorySessionStore implements SessionStore {
  private sessions = new Map<string, Entry>();
  private readonly keep?: SignInFolder;
  private readonly renewing = new Set<Promise<unknown>>();
  private readonly limits: SessionLimits;
  private readonly now: () => number;
  private sweptAt = 0;
  /** Called with each session the store ended itself: it ran out, or made room for a newer one. */
  onEnd?: (session: PortalSession) => void;

  constructor(opts: Partial<SessionLimits> & { now?: () => number; keep?: SignInFolder } = {}) {
    const { now, keep, ...limits } = opts;
    this.keep = keep;
    this.limits = { ...SESSION_LIMITS, ...limits };
    this.now = now ?? Date.now;
  }

  get size(): number { return this.sessions.size; }

  private idle(entry: { usedAt: number }): boolean { return this.now() - entry.usedAt >= this.limits.idleMs; }

  private over(startedAt: number, usedAt: number, heldUntil: number): boolean {
    const now = this.now();
    return (this.idle({ usedAt }) && now >= heldUntil) || now - startedAt >= this.limits.absoluteMs;
  }

  /** What another portal on the folder wrote counts too: there the person may still be at work. */
  private idleEverywhere(entry: Entry): boolean {
    if (!this.idle(entry)) return false;
    if (entry.kept) entry.usedAt = Math.max(entry.usedAt, this.keep!.usedAt(entry.ref));
    return this.idle(entry);
  }

  private ended(entry: Entry): boolean {
    const now = this.now();
    if (entry.kept && now - entry.kept.seenAt >= LOOK_AGAIN_MS) {
      if (!this.keep!.hasSession(entry.ref)) return true;
      entry.kept.seenAt = now;
    }
    if (!this.over(entry.startedAt, entry.usedAt, entry.heldUntil ?? 0)) return false;
    this.idleEverywhere(entry);
    return this.over(entry.startedAt, entry.usedAt, Math.max(entry.heldUntil ?? 0, entry.kept ? this.keep!.heldUntil(entry.ref) : 0));
  }

  /** The session, also when only the folder has it. */
  private entry(id: string): Entry | undefined {
    const here = this.sessions.get(id);
    if (here || !this.keep || !id || id.length > 200) return here;
    const was = this.keep.openSession(id);
    if (!was) return undefined;
    const now = this.now();
    const entry: Entry = {
      session: { id, principal: was.principal, createdAt: was.createdAt, ...(was.grant ? { factoryGrant: was.grant } : {}) },
      ref: refOf(id), startedAt: was.startedAt, usedAt: was.usedAt, kept: { seenAt: now, usedAt: was.usedAt }, unconfirmed: true,
    };
    this.sessions.set(id, entry);
    return entry;
  }

  private end(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.delete(id);
    this.onEnd?.(entry.session);
  }

  private sweep(): void {
    this.sweptAt = this.now();
    for (const [id, entry] of this.sessions) if (this.ended(entry)) this.end(id);
    this.keep?.sweep(this.sweptAt, (startedAt, usedAt, held) => this.over(startedAt, usedAt + WRITE_USE_MS, held), new Map([...this.sessions.values()].map((e) => [e.ref, Boolean(e.kept)])));
  }

  create(principal: string, factoryGrant?: FactoryGrant): PortalSession {
    this.sweep();
    const byUse = [...this.sessions.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
    const open = new Set(byUse.map(([, e]) => e.ref));
    const own: Array<{ usedAt: number; end: () => void }> = [
      ...byUse.filter(([, e]) => e.session.principal === principal).map(([id, e]) => ({ usedAt: e.usedAt, end: () => this.end(id) })),
      // From before a restart, or of another portal on the folder.
      ...(this.keep?.sessionsOf(principal) ?? []).filter((s) => !open.has(s.ref)).map((s) => ({ usedAt: s.usedAt, end: () => this.keep!.endUnopened(s.ref) })),
    ].sort((a, b) => a.usedAt - b.usedAt);
    for (const s of own.slice(0, Math.max(0, own.length - this.limits.maxPerPerson + 1))) s.end();
    for (const [id] of byUse) {
      if (this.sessions.size < this.limits.max) break;
      this.end(id);
    }
    const at = this.now();
    const session: PortalSession = { id: randomUUID(), principal, createdAt: new Date(at).toISOString(), ...(factoryGrant ? { factoryGrant } : {}) };
    const entry: Entry = { session, ref: refOf(session.id), startedAt: at, usedAt: at };
    if (this.keep?.saveSession(session.id, this.forFolder(entry))) entry.kept = { seenAt: at, usedAt: at };
    this.sessions.set(session.id, entry);
    return session;
  }

  private forFolder(e: Entry): { principal: string; createdAt: string; startedAt: number; usedAt: number; grant?: FactoryGrant } {
    const { principal, createdAt, factoryGrant } = e.session;
    return { principal, createdAt, startedAt: e.startedAt, usedAt: e.usedAt, ...(factoryGrant ? { grant: factoryGrant } : {}) };
  }

  get(id: string): PortalSession | null {
    // Sessions nobody comes back to are dropped too, so their factory authorization does not stay in memory.
    if (this.now() - this.sweptAt >= MINUTE) this.sweep();
    const entry = this.entry(id);
    if (!entry) return null;
    if (this.ended(entry)) { this.end(id); return null; }
    return entry.session;
  }

  signedIn(principal: string): PortalSession | null {
    const own = [...this.sessions.values()].filter((e) => e.session.principal === principal && e.session.factoryGrant && !e.unconfirmed).sort((a, b) => b.usedAt - a.usedAt);
    return own.find((e) => !this.ended(e))?.session ?? null;
  }

  forBrowser(id: string): PortalSession | null {
    const session = this.get(id);
    return session && !this.idleEverywhere(this.sessions.get(id)!) ? session : null;
  }

  touch(id: string): void {
    const entry = this.sessions.get(id);
    if (entry && !this.ended(entry) && !this.idle(entry)) {
      entry.usedAt = this.now();
      if (entry.kept && entry.usedAt - entry.kept.usedAt >= WRITE_USE_MS && this.keep!.used(entry.ref, entry.usedAt)) entry.kept.usedAt = entry.usedAt;
    }
  }

  hold(id: string, until: number): void {
    const entry = this.entry(id);
    if (entry) entry.heldUntil = until;
  }

  endsAt(id: string): number {
    const entry = this.sessions.get(id);
    return entry ? entry.startedAt + this.limits.absoluteMs : 0;
  }

  delete(id: string): boolean {
    this.sessions.delete(id);
    return this.keep?.dropSession(refOf(id)) ?? true;
  }

  unconfirmed(id: string): boolean { return Boolean(this.sessions.get(id)?.unconfirmed); }
  confirmed(id: string): void { const e = this.sessions.get(id); if (e) delete e.unconfirmed; }

  renewAlone(id: string, used: FactoryGrant, ask: (grant: FactoryGrant) => Promise<Renewed>): Promise<Renewed> {
    const job = this.renew(id, used, ask);
    this.renewing.add(job);
    return job.finally(() => this.renewing.delete(job));
  }

  /** When no renewal is on its way any more. A portal that stops waits for it: the new authorization must not be lost. */
  async settled(): Promise<void> { while (this.renewing.size) await Promise.allSettled([...this.renewing]); }

  private async renew(id: string, used: FactoryGrant, ask: (grant: FactoryGrant) => Promise<Renewed>): Promise<Renewed> {
    const entry = this.sessions.get(id);
    if (!entry) return 'refused';
    /** Ended while the factory was asked: signed out here, or in another portal on the folder. */
    const over = () => this.sessions.get(id) !== entry || Boolean(entry.kept && !this.keep!.hasSession(entry.ref));
    /** It does not come back, and the authorization that arrived too late is revoked like that of any session that ends. */
    const tooLate = (late: FactoryGrant): Renewed => {
      entry.session.factoryGrant = late;
      this.delete(id);
      this.onEnd?.(entry.session);
      return 'refused';
    };
    if (!entry.kept) {
      const got = await ask(used);
      return typeof got !== 'string' && over() ? tooLate(got) : got;
    }
    const release = await this.keep!.lock(entry.ref);
    if (!release) return 'unknown';
    try {
      // Another portal may have renewed it, or ended the session, before this one had its turn. The factory takes a
      // refresh token once: a second use counts as theft there and ends the sign-in.
      const now = this.keep!.openSession(id);
      if (now === undefined) return 'unknown';
      if (!now?.grant) return 'refused';
      if (now.grant.accessToken !== used.accessToken) return entry.session.factoryGrant = now.grant;
      if (release === 'broken') {
        // A full or read-only disk: this session goes on in memory only.
        this.keep!.dropSession(entry.ref);
        delete entry.kept;
      }
      const got = await ask(now.grant);
      if (got === 'unknown') return got;
      if (got !== 'refused') {
        entry.session.factoryGrant = got;
        if (over()) return tooLate(got);
        if (!entry.kept || this.keep!.saveSession(id, { ...this.forFolder(entry), usedAt: Math.max(entry.usedAt, now.usedAt) })) return got;
        if (over()) return tooLate(got);
      }
      // Refused, or the new one could not be written: what the folder has is worth nothing any more.
      this.keep!.dropSession(entry.ref);
      delete entry.kept;
      return got;
    } finally { if (release !== 'broken') release(); }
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
