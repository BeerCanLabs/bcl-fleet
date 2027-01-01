// A person's own AI signs in as that person (docs/portal-sign-in.md, "Your AI signs in as you"). The AI asks for a code,
// the person approves it in a browser where they are signed in, and the AI gets a token of the portal's own. The token
// stands for the person's portal session, so the AI can do what that person can and nothing else, and it ends with the
// session. It never holds the person's factory or GitHub authorization. What acts for a person is in memory and, like the
// sessions, in the data folder (sign-in-folder.ts), so it goes on after a restart; codes are only in memory. Codes and tokens
// are kept only as hashes and never logged.

import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { AGENT_HEADER } from './agent-credential.ts';
import { refOf, type SignInFolder } from './sign-in-folder.ts';

/** Where a person approves an AI's code, and sees and ends what acts for them. */
export const AI_PAGE_PATH = '/ui/ai';

const MINUTE = 60_000;
/** The longest an AI acts for a person after one approval. */
export const AI_ACCESS_MS = 8 * 60 * MINUTE;
/** How long a code can be approved. */
export const CODE_MS = 10 * MINUTE;
/** How long the AI waits between two questions. */
export const POLL_SECONDS = 5;
/** How many AIs act for one person at once. */
const MAX_PER_PERSON = 5;
/** New codes for one network address, where it is reliably known: asking for one needs no sign-in. */
const CODES_PER_ADDRESS = 30;
/** Codes that wait at once, for everyone. A new one is never refused for this: the oldest that nobody has opened goes. */
const OPEN_CODES = 10_000;
/** Wrong codes one person can enter within the life of a code. */
const WRONG_CODES = 20;
const TOKEN_PREFIX = 'portal_ai_';
/** No letters or digits that look alike, and no vowels, so no words. */
const LETTERS = 'BCDFGHJKMNPQRSTVWXZ23456789';

/** An AI that acts for a person now. */
export interface AiAccess {
  id: string;
  person: string;
  sessionId: string;
  /** What the AI called itself. The portal cannot check it. */
  name: string;
  startedAt: number;
  endsAt: number;
}

/** `sessionId` is empty for one from before a restart until it comes with its token: only then can it be read. */
interface Kept extends AiAccess { token?: string; checkedAt: number; session: string; /** In the folder. */ kept?: true }
interface Asked { id: string; name: string; userCode: string; askedAt: number; until: number; polledAt: number; from: string | null; person?: string; access?: string; refused?: true; /** The AI has its answer. */ answered?: true }

/** What the person sees before they decide. */
export interface AskedView { code: string; name: string; askedAt: number; until: number; proof: string }

export type TokenAnswer =
  | { token: string; access: AiAccess }
  | { error: 'authorization_pending' | 'slow_down' | 'access_denied' | 'expired_token' };

const hash = refOf;
/** How long this portal relies on what it read in the folder: another portal may have let an AI in or ended one. */
const LOOK_AGAIN_MS = 1_000;

/** What an AI calls itself, without anything that could change how the page around it reads. */
export function cleanName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/[\p{C}\p{Z}\s"“”<>]+/gu, ' ').trim() : '';
  return [...text].slice(0, 60).join('').trim() || 'AI agent';
}

/** A code as the portal writes it, however the person typed it. */
export function cleanCode(raw: string | null | undefined): string {
  const c = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : '';
}

export class AiAccessDesk {
  private readonly now: () => number;
  /** Signs the approval form: it works only for the person and the request it was shown for. New at each start. */
  private readonly secret = randomBytes(32);
  /** By the hash of the code only the AI has. */
  private readonly asked = new Map<string, Asked>();
  private readonly access = new Map<string, Kept>();
  private readonly byToken = new Map<string, string>();
  private readonly wrong = new Map<string, { count: number; since: number }>();
  private readonly byCode = new Map<string, string>();
  private readonly newCodes = new Map<string, { count: number; since: number }>();
  /** Called when an AI starts or stops needing a session, with when it is no longer needed (0: not any more). */
  onHold?: (sessionId: string, until: number) => void;

  private readonly keep?: SignInFolder;
  private lookedAt = -Infinity;

  constructor(opts: { now?: () => number; keep?: SignInFolder } = {}) { this.now = opts.now ?? Date.now; this.keep = opts.keep; }

  /** Takes over what the folder says: AIs from before a restart, and those another portal let in or ended. */
  private refreshFromFolder(now = false): void {
    if (!this.keep || (!now && this.now() - this.lookedAt < LOOK_AGAIN_MS)) return;
    this.lookedAt = this.now();
    const refs = this.keep.aiRefs();
    if (!refs) return;
    const there = new Set(refs);
    for (const a of [...this.access.values()]) if (a.kept && !there.has(a.token!)) this.drop(a.id);
    for (const ref of there) if (!this.byToken.has(ref)) this.take(ref);
  }

  private take(ref: string): void {
    const a = this.keep?.readAi(ref);
    if (!a) return;
    this.access.set(a.id, { id: a.id, person: a.person, name: a.name, startedAt: a.startedAt, endsAt: a.endsAt, session: a.session, sessionId: '', token: ref, checkedAt: 0, kept: true });
    this.byToken.set(ref, a.id);
  }

  private sweep(): void {
    const now = this.now();
    // They all live equally long, so the oldest are the first.
    for (const [key, a] of this.asked) {
      if (now < a.until) break;
      this.forget(key);
    }
    for (const a of [...this.access.values()]) if (now >= a.endsAt) this.drop(a.id);
    for (const [who, w] of this.wrong) if (now - w.since >= CODE_MS) this.wrong.delete(who);
  }

  private forget(key: string): void {
    const a = this.asked.get(key);
    if (!a) return;
    this.byCode.delete(a.userCode);
    this.asked.delete(key);
    // Approved, but the AI never came for its token.
    if (a.access && !a.answered) this.drop(a.access);
  }

  /** Room for one more: whoever has the most codes loses the oldest that nobody has opened, so it is not somebody else's. */
  private makeRoom(): void {
    if (this.asked.size < OPEN_CODES) return;
    const unopened = [...this.asked].filter(([, a]) => !a.person);
    const held = new Map<string | null, number>();
    for (const [, a] of unopened) held.set(a.from, (held.get(a.from) ?? 0) + 1);
    const most = [...held].reduce<[string | null, number]>((x, y) => (y[1] > x[1] ? y : x), [null, 0])[0];
    this.forget((unopened.find(([, a]) => a.from === most) ?? [...this.asked][0]!)[0]);
  }

  /** A new request of an AI. `from`: its network address, where that is reliably known. Null when too many came from there. */
  start(name: unknown, from: string | null = null): { deviceCode: string; userCode: string; expiresIn: number; interval: number } | null {
    this.sweep();
    const now = this.now();
    if (from !== null) {
      for (const [k, c] of this.newCodes) if (now - c.since >= MINUTE) this.newCodes.delete(k);
      const mine = this.newCodes.get(from) ?? { count: 0, since: now };
      this.newCodes.set(from, mine);
      if (++mine.count > CODES_PER_ADDRESS) return null;
    }
    this.makeRoom();
    let userCode = '';
    do userCode = cleanCode(Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('')); while (this.byCode.has(userCode));
    const deviceCode = randomBytes(32).toString('base64url');
    const key = hash(deviceCode);
    this.byCode.set(userCode, key);
    this.asked.set(key, { id: randomUUID(), name: cleanName(name), userCode, askedAt: now, until: now + CODE_MS, polledAt: 0, from });
    return { deviceCode, userCode, expiresIn: CODE_MS / 1000, interval: POLL_SECONDS };
  }

  private proof(sessionId: string, a: Asked): string {
    return createHmac('sha256', this.secret).update(`${sessionId}\n${a.id}`).digest('base64url');
  }

  /**
   * The request with this code, for a signed-in person to decide. Whoever looks at it first is the only one who can
   * decide it. 'unknown' also for one that ran out, and for another person's. 'decided': this person has decided it before,
   * such as when they load the page again; that is no wrong code.
   */
  look(code: string, by: { id: string; principal: string }): AskedView | 'unknown' | 'decided' | 'too-many' {
    this.sweep();
    const wrong = this.wrong.get(by.principal);
    if (wrong && wrong.count >= WRONG_CODES) return 'too-many';
    const a = this.asked.get(this.byCode.get(code) ?? '');
    if (a && a.person === by.principal && (a.refused || a.access)) return 'decided';
    if (!a || (a.person && a.person !== by.principal)) {
      if (code) this.wrong.set(by.principal, { count: (wrong?.count ?? 0) + 1, since: wrong?.since ?? this.now() });
      return 'unknown';
    }
    a.person = by.principal;
    return { code: a.userCode, name: a.name, askedAt: a.askedAt, until: a.until, proof: this.proof(by.id, a) };
  }

  /** The person's decision. `sessionEndsAt` is when their session ends whatever they do: the AI cannot act longer. */
  decide(o: { code: string; proof: string; approve: boolean; by: { id: string; principal: string }; sessionEndsAt: number }): AiAccess | 'refused' | 'unknown' | 'decided' | 'too-many' {
    const seen = this.look(o.code, o.by);
    if (typeof seen === 'string') return seen;
    const given = Buffer.from(hash(o.proof));
    if (!timingSafeEqual(given, Buffer.from(hash(seen.proof)))) return 'unknown';
    const a = this.asked.get(this.byCode.get(seen.code)!)!;
    if (!o.approve) { a.refused = true; return 'refused'; }
    // The one that has acted longest makes room.
    const own = this.list(o.by.principal);
    for (const old of own.slice(0, Math.max(0, own.length - MAX_PER_PERSON + 1))) this.drop(old.id);
    const now = this.now();
    const access: Kept = { id: randomUUID(), person: o.by.principal, sessionId: o.by.id, session: hash(o.by.id), name: a.name, startedAt: now, endsAt: Math.min(now + AI_ACCESS_MS, o.sessionEndsAt), checkedAt: now };
    this.access.set(access.id, access);
    a.access = access.id;
    this.hold(access.sessionId);
    return this.view(access);
  }

  /** The AI asks whether the person has decided. The token is given once; after that the code is worth nothing. */
  collect(deviceCode: unknown): TokenAnswer {
    this.sweep();
    const key = typeof deviceCode === 'string' && deviceCode.length <= 200 ? hash(deviceCode) : '';
    const a = this.asked.get(key);
    if (!a || a.answered) return { error: 'expired_token' };
    if (a.refused) { a.answered = true; return { error: 'access_denied' }; }
    const now = this.now();
    if (!a.access) {
      const early = now - a.polledAt < (POLL_SECONDS - 1) * 1000;
      a.polledAt = now;
      return { error: early ? 'slow_down' : 'authorization_pending' };
    }
    a.answered = true;
    const access = this.access.get(a.access);
    // Ended by the person, or with their session, before the AI came for it.
    if (!access) return { error: 'access_denied' };
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    access.token = hash(token);
    this.byToken.set(access.token, access.id);
    if (this.keep?.saveAi(token, this.view(access), access.sessionId)) access.kept = true;
    return { token, access: this.view(access) };
  }

  /** The AI a token belongs to. Null when it ended or never was one. */
  find(token: string): AiAccess | null {
    this.refreshFromFolder();
    const ref = hash(token);
    if (!this.byToken.has(ref)) this.take(ref);
    const id = this.byToken.get(ref);
    const a = id ? this.access.get(id) : undefined;
    if (!a) return null;
    if (this.now() >= a.endsAt) { this.drop(a.id); return null; }
    if (!a.sessionId) {
      const under = this.keep?.sessionOf(token);
      // It cannot be read now: no access with this request, and the next one may have it.
      if (under === undefined && this.keep) return null;
      a.sessionId = under ?? '';
      if (!a.sessionId) { this.drop(a.id); return null; }
      this.hold(a.sessionId);
    }
    return this.view(a);
  }

  /** Whether the factory was last asked about this person longer ago than `ms`. Asking is the caller's work. */
  checkDue(id: string, ms: number): boolean {
    const a = this.access.get(id);
    return Boolean(a && this.now() - a.checkedAt >= ms);
  }

  checked(id: string): void {
    const a = this.access.get(id);
    if (a) a.checkedAt = this.now();
  }

  /** Who acts for a person now, the longest first. */
  list(person: string): AiAccess[] {
    this.refreshFromFolder();
    const now = this.now();
    return [...this.access.values()].filter((a) => a.person === person && now < a.endsAt).sort((a, b) => a.startedAt - b.startedAt).map((a) => this.view(a));
  }

  /**
   * Ends one AI of this person, or all of them: how many, and for how many the file could not be deleted. Those have no access
   * to this portal any more, but would have it again after a restart if the file is still there then.
   */
  end(person: string, id?: string): { ended: number; notDeleted: number } {
    this.refreshFromFolder(true);
    const own = [...this.access.values()].filter((a) => a.person === person && (!id || a.id === id));
    return { ended: own.length, notDeleted: own.filter((a) => !this.drop(a.id)).length };
  }

  /** The person's session ended, and with it their rights. */
  endSession(sessionId: string): void {
    this.refreshFromFolder(true);
    const session = hash(sessionId);
    for (const a of [...this.access.values()]) if (a.session === session) this.drop(a.id);
  }

  /** False when its file could not be deleted. */
  private drop(id: string): boolean {
    const a = this.access.get(id);
    if (!a) return true;
    this.access.delete(id);
    if (a.token) this.byToken.delete(a.token);
    const gone = !a.kept || this.keep!.dropAi(a.token!);
    if (a.sessionId) this.hold(a.sessionId);
    return gone;
  }

  private hold(sessionId: string): void {
    this.onHold?.(sessionId, Math.max(0, ...[...this.access.values()].filter((a) => a.session === hash(sessionId)).map((a) => a.endsAt)));
  }

  private view(a: Kept): AiAccess {
    return { id: a.id, person: a.person, sessionId: a.sessionId, name: a.name, startedAt: a.startedAt, endsAt: a.endsAt };
  }
}

/**
 * The token of a person's AI on a request, or null. The factory's front door removes the Authorization header from a
 * request to an add-on, so the token is also taken from the header the fleet's agents use. Any other credential there is
 * an agent's, and is left to agent-credential.ts.
 */
export function aiTokenOf(req: IncomingMessage): string | null {
  const own = req.headers[AGENT_HEADER];
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1];
  return [own, bearer].find((v): v is string => typeof v === 'string' && v.startsWith(TOKEN_PREFIX) && v.length <= 200) ?? null;
}
