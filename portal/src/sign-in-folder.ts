// Sign-ins that outlive a restart of the portal (docs/portal-sign-in.md, "After a restart or an update"). One small file
// for each browser session and one for each AI that acts for a person, in the data folder.
//
// Nothing in the folder opens anything. A file is named by the SHA-256 of the session id or the AI's token, and what is
// secret in it is encrypted with a key made from that same session id or token, which only the browser or the AI has. So the
// person's factory authorization can be read again only while a request that carries the cookie or the token is there.
// What a person may do is never written down.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from './data-folder-write.ts';
import { fileLock } from './file-lock.ts';
import type { FactoryGrant } from './session.ts';

export interface KeptSession { principal: string; createdAt: string; startedAt: number; usedAt: number; grant?: FactoryGrant }
/** What is readable of an AI without its token: what the person sees of it, and when it ends. */
export interface KeptAi { id: string; person: string; name: string; startedAt: number; endsAt: number; /** The hash of the session it acts under. */ session: string }

/** A portal that stopped while it held the lock. Longer than a renewal at the factory can take. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 12_000;

/** The name of a session id or token in the folder. */
export const refOf = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('base64url');
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';
const isRef = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
const same = (a: string, b: unknown): boolean => typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const keyOf = (secret: string): Buffer => Buffer.from(hkdfSync('sha256', secret, '', 'bcl-fleet portal sign-in', 32));
function seal(secret: string, text: string, about: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyOf(secret), iv);
  c.setAAD(Buffer.from(about));
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}
/** Throws when it is not what was sealed for this. */
function unseal(secret: string, sealed: unknown, about: string): string {
  const b = Buffer.from(String(sealed), 'base64url');
  const d = createDecipheriv('aes-256-gcm', keyOf(secret), b.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(about));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export class SignInFolder {
  private readonly dir: string;
  private readonly at: string;
  /** What this portal ended, by path, and when. It is never read again, also when its file could not be deleted or came back. */
  private readonly ended = new Map<string, number>();

  /** `factoryUrl`: a sign-in at one factory is none at another. */
  constructor(dir: string, factoryUrl = '') {
    this.dir = dir;
    this.at = factoryUrl;
  }

  private path(kind: 's' | 'a', ref: string): string { return join(this.dir, `${kind}-${ref}.json`); }
  /** False when it is still there. */
  private remove(path: string): boolean { try { unlinkSync(path); return true; } catch (err) { return isMissing(err); } }
  private drop(path: string): boolean {
    this.ended.set(path, Date.now());
    return this.remove(path);
  }

  /**
   * What is in a file; null when there is none, undefined when it cannot be read now. One that makes no sense is removed:
   * it counts as signed out.
   */
  private read(kind: 's' | 'a', ref: string): Record<string, unknown> | null | undefined {
    if (this.ended.has(this.path(kind, ref))) return null;
    let text: string;
    try { text = readFileSync(this.path(kind, ref), 'utf8'); } catch (err) { return isMissing(err) ? null : undefined; }
    try {
      const v = JSON.parse(text) as Record<string, unknown>;
      if (v && v.v === 1 && same(ref, v.ref)) return v;
    } catch { /* not ours */ }
    this.drop(this.path(kind, ref));
    return null;
  }

  private write(kind: 's' | 'a', ref: string, v: object): boolean {
    if (this.ended.has(this.path(kind, ref))) return false;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeDataFileSync(this.path(kind, ref), JSON.stringify({ v: 1, ref, ...v }), undefined, 0o600);
      return true;
    } catch { return false; }
  }

  // ---- Browser sessions.

  private aboutSession(ref: string, startedAt: unknown): string { return JSON.stringify(['session', this.at, ref, startedAt]); }

  /** False only when it is certainly not there: a disk that fails for a moment signs nobody out. */
  hasSession(ref: string): boolean {
    if (this.ended.has(this.path('s', ref))) return false;
    try { statSync(this.path('s', ref)); return true; } catch (err) { return !isMissing(err); }
  }

  /**
   * Ends it, in every portal on the folder. Only who holds the lock writes the file. When another portal holds it now, a mark
   * beside the file tells it to delete what it is about to write. False when the file could not be deleted.
   */
  dropSession(ref: string): boolean {
    if (!this.hasSession(ref)) return this.drop(this.path('s', ref));
    let release: (() => void) | null = null;
    try { release = fileLock(this.lockPath(ref), 0, LOCK_STALE_MS); } catch { /* the folder takes no lock */ }
    try {
      if (!release) try { writeFileSync(this.endedMark(ref), '', { mode: 0o600 }); } catch { /* then it takes no new file either */ }
      return this.drop(this.path('s', ref));
    } finally { release?.(); }
  }
  private endedMark(ref: string): string { return `${this.path('s', ref)}.ended`; }

  /** Only with the lock, except for a new session. The mark is looked at after the write, so one of the two always deletes the file. */
  private writeSession(ref: string, v: object): boolean {
    if (!this.write('s', ref, v)) return false;
    if (!existsSync(this.endedMark(ref))) return true;
    this.drop(this.path('s', ref));
    return false;
  }

  /** Whose session it is, to count them: nothing that says the same about two sessions of one person. */
  private who(ref: string, principal: string): string { return refOf(JSON.stringify([ref, principal])); }

  /** False when it could not be written: then the session lives only as long as this portal. */
  saveSession(id: string, s: KeptSession): boolean {
    const ref = refOf(id), { startedAt, usedAt, ...secret } = s;
    return this.writeSession(ref, { startedAt, usedAt, who: this.who(ref, s.principal), sealed: seal(id, JSON.stringify(secret), this.aboutSession(ref, startedAt)) });
  }

  /** A person's sessions, also those nobody has come back to since the portal started. */
  sessionsOf(principal: string): Array<{ ref: string; usedAt: number }> {
    return (this.names('s') ?? []).flatMap((ref) => {
      const v = this.read('s', ref);
      return v && same(this.who(ref, principal), v.who) ? [{ ref, usedAt: isTime(v.usedAt) ? v.usedAt : 0 }] : [];
    });
  }

  /** Ends a session this portal has not open, and the AIs under it. */
  endUnopened(ref: string): void {
    for (const ai of this.aiRefs() ?? []) if (this.readAi(ai)?.session === ref) this.dropAi(ai);
    this.dropSession(ref);
  }

  /** Undefined when it cannot be read now: that signs nobody out. */
  openSession(id: string): KeptSession | null | undefined {
    const ref = refOf(id), v = this.read('s', ref);
    if (!v) return v;
    try {
      const secret = JSON.parse(unseal(id, v.sealed, this.aboutSession(ref, v.startedAt))) as Omit<KeptSession, 'startedAt' | 'usedAt'>;
      if (isTime(v.startedAt) && isTime(v.usedAt) && typeof secret.principal === 'string') return { ...secret, startedAt: v.startedAt, usedAt: v.usedAt };
    } catch { /* changed, or of another factory */ }
    this.dropSession(ref);
    return null;
  }

  /** When the person last used it, as every portal on this folder wrote it. */
  usedAt(ref: string): number {
    const at = this.read('s', ref)?.usedAt;
    return isTime(at) ? at : 0;
  }

  /** False when another one is writing it, or it has ended. */
  used(ref: string, at: number): boolean {
    let release: (() => void) | null = null;
    try { release = fileLock(this.lockPath(ref), 0, LOCK_STALE_MS); } catch { /* no folder */ }
    if (!release) return false;
    try {
      const v = this.read('s', ref);
      return Boolean(v && this.writeSession(ref, { ...v, usedAt: Math.max(at, isTime(v.usedAt) ? v.usedAt : 0) }));
    } finally { release(); }
  }

  private lockPath(ref: string): string { return `${this.path('s', ref)}.lock`; }

  /** One portal at a time renews a session's factory authorization. Null when another one holds it for too long, 'broken' when the folder takes no lock. */
  async lock(ref: string): Promise<(() => void) | null | 'broken'> {
    for (const until = Date.now() + LOCK_WAIT_MS; ;) {
      try {
        const release = fileLock(this.lockPath(ref), 0, LOCK_STALE_MS);
        if (release) return release;
      } catch { return 'broken'; }
      if (Date.now() >= until) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // ---- AIs.

  private aboutAi(ref: string, a: KeptAi): string { return JSON.stringify(['ai', this.at, ref, a.id, a.person, a.name, a.startedAt, a.endsAt, a.session]); }

  /** The session id is readable only with the AI's token. */
  saveAi(token: string, a: Omit<KeptAi, 'session'>, sessionId: string): boolean {
    const ref = refOf(token), session = refOf(sessionId);
    if (!this.hasSession(session)) return false;
    const kept = { id: a.id, person: a.person, name: a.name, startedAt: a.startedAt, endsAt: a.endsAt, session };
    return this.write('a', ref, { ...kept, sealed: seal(token, sessionId, this.aboutAi(ref, kept)) });
  }

  readAi(ref: string): KeptAi | null { return this.aiIn(ref, this.read('a', ref)); }

  private aiIn(ref: string, v: Record<string, unknown> | null | undefined): KeptAi | null {
    if (!v) return null;
    if ([v.id, v.person, v.name].every((x) => typeof x === 'string') && isTime(v.startedAt) && isTime(v.endsAt) && isRef(v.session)) return v as unknown as KeptAi;
    this.dropAi(ref);
    return null;
  }

  /** The session an AI acts under, for whoever has its token. Undefined when it cannot be read now. */
  sessionOf(token: string): string | null | undefined {
    const ref = refOf(token), v = this.read('a', ref), a = this.aiIn(ref, v);
    if (v === undefined) return undefined;
    if (!v || !a) return null;
    try {
      const id = unseal(token, v.sealed, this.aboutAi(ref, a));
      if (same(a.session, refOf(id))) return id;
    } catch { /* changed, or of another factory */ }
    this.dropAi(ref);
    return null;
  }

  /** False when its file could not be deleted. This portal does not read it again, and tries again every minute. */
  dropAi(ref: string): boolean { return this.drop(this.path('a', ref)); }

  /** Null when the folder cannot be read now. */
  private names(kind: 's' | 'a'): string[] | null {
    try { return readdirSync(this.dir).flatMap((n) => (n.startsWith(`${kind}-`) && n.endsWith('.json') && isRef(n.slice(2, -5)) && !this.ended.has(join(this.dir, n)) ? [n.slice(2, -5)] : [])); } catch (err) { return isMissing(err) ? [] : null; }
  }
  aiRefs(): string[] | null { return this.names('a'); }

  /** Until when an AI still needs this session; 0: none does. */
  heldUntil(session: string): number {
    return Math.max(0, ...(this.aiRefs() ?? []).map((r) => this.readAi(r)).filter((a) => a?.session === session).map((a) => a!.endsAt));
  }

  /**
   * Removes what ended while nobody was there to end it. `live`: sessions this portal has open and ends itself, with whether
   * each is in the folder. One that is not, because the disk took no file, goes on in memory, and so do its AIs. One that
   * should have a file and has none was ended by another portal. `over`: whether a session with these times has ended.
   */
  sweep(now: number, over: (startedAt: number, usedAt: number, heldUntil: number) => boolean, live: ReadonlyMap<string, boolean>): void {
    for (const ref of this.aiRefs() ?? []) {
      const a = this.readAi(ref);
      if (a && (now >= a.endsAt || (live.get(a.session) !== false && !this.hasSession(a.session)))) this.dropAi(ref);
    }
    for (const ref of this.names('s') ?? []) {
      if (live.has(ref)) continue;
      const v = this.read('s', ref);
      if (v && (!isTime(v.startedAt) || !isTime(v.usedAt) || (over(v.startedAt, v.usedAt, 0) && over(v.startedAt, v.usedAt, this.heldUntil(ref))))) this.dropSession(ref);
    }
    for (const [path, at] of this.ended) if (this.remove(path) && Date.now() - at > 10 * LOCK_STALE_MS) this.ended.delete(path);
    // Of a portal that stopped, or of a session that ended while another portal wrote it.
    try {
      for (const n of readdirSync(this.dir)) if (/\.(lock|ended)$/.test(n) && Date.now() - statSync(join(this.dir, n)).mtimeMs > 10 * LOCK_STALE_MS) this.remove(join(this.dir, n));
    } catch { /* gone meanwhile */ }
  }
}
