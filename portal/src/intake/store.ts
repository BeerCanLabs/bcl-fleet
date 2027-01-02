// PRD intake for a registered product. Submitting a PRD opens a session with Archie only.
// After the PRD is accepted, Archie publishes draft epics and an epic map for the team.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import { parseDataFile } from '../kept-file.ts';
import type { PrdFileNote } from './prd-file.ts';

/** The longest PRD, in characters. */
export const MAX_PRD_CHARS = 400_000;

export interface ArchieMessage {
  from: 'member' | 'archie';
  text: string;
}

export interface ArchieSession {
  id: string;
  productId: string;
  actor: string;
  prd: string;
  createdAt: string;
  agent: 'archie';
  participants: ['archie'];
  messages: ArchieMessage[];
  /** The file the PRD was read from. */
  file?: PrdFileNote;
  /** factory: Archie runs in the factory. local-stand-in: the portal drafts the map itself (no factory configured). */
  runner?: 'factory' | 'local-stand-in';
}

export class IntakeError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

/** The PRD as it is taken, or why it is not. */
export function checkedPrd(text: string, file?: PrdFileNote): string {
  const prd = text.replace(/^\uFEFF/, '').trim();
  if (!prd) throw new IntakeError('prd_required', ['paste a PRD or choose a file to open a session with Archie']);
  if (prd.length > MAX_PRD_CHARS) throw new IntakeError('prd_invalid', ['the PRD is too large: it may have at most 400,000 characters']);
  assertNoSecrets({ prd, file: file?.name });
  return prd;
}

export class ArchieIntakeStore {
  private sessions = new Map<string, ArchieSession>();
  private readonly dataDir?: string;
  /** A reply was noted that the file does not have. */
  private noted = false;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    if (!this.dataDir) return;
    try {
      const snap = parseDataFile(readFileSync(join(this.dataDir, 'archie-sessions.json'), 'utf8'), join(this.dataDir, 'archie-sessions.json')) as { sessions?: ArchieSession[] };
      for (const s of snap.sessions ?? []) this.sessions.set(s.id, s);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(): void {
    if (!this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    writeDataFileSync(join(this.dataDir, 'archie-sessions.json'), JSON.stringify({ sessions: [...this.sessions.values()] }, null, 2));
    this.noted = false;
  }

  saveNoted(): void { if (this.noted) this.save(); }

  /**
   * Replace Archie's reply in a session, for example to show the factory run's state. With `note` it is kept in memory
   * until the next save, for a page view.
   */
  setArchieReply(sessionId: string, text: string, opts: { note?: boolean } = {}): ArchieSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const reply = session.messages.find((m) => m.from === 'archie');
    if (reply?.text === text) return session; // this file holds every PRD: do not rewrite it on each page view
    if (reply) reply.text = text;
    else session.messages.push({ from: 'archie', text });
    if (opts.note) this.noted = true;
    else this.save();
    return session;
  }

  open(opts: {
    productId: string;
    productName: string;
    actor: string;
    prd: string;
    file?: PrdFileNote | undefined;
    draft?: { revision: number; epicCount: number; hasInitiative: boolean };
    runner?: 'factory' | 'local-stand-in';
    archieReply?: string;
  }): ArchieSession {
    const prd = checkedPrd(opts.prd, opts.file);
    const draftLine = opts.draft
      ? ` I drafted ${opts.draft.epicCount} epic${opts.draft.epicCount === 1 ? '' : 's'} and ${opts.draft.hasInitiative ? 'an initiative map with epic maps' : 'an epic map'} for the team. Draft revision ${opts.draft.revision} is published.`
      : '';
    const session: ArchieSession = {
      id: randomUUID(),
      productId: opts.productId,
      actor: opts.actor,
      prd,
      ...(opts.file ? { file: opts.file } : {}),
      createdAt: new Date().toISOString(),
      agent: 'archie',
      participants: ['archie'],
      runner: opts.runner ?? 'local-stand-in',
      messages: [
        { from: 'member', text: prd },
        {
          from: 'archie',
          text: opts.archieReply ?? `Hi, I'm Archie (local stand-in: no factory is configured, so the portal drafted this map itself). I received your PRD for ${opts.productName}. This session is with me.${draftLine}`,
        },
      ],
    };
    this.sessions.set(session.id, session);
    this.save();
    return session;
  }

  attachDraft(sessionId: string, draft: { revision: number; epicCount: number; hasInitiative: boolean }): ArchieSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const reply = session.messages.find((m) => m.from === 'archie');
    if (reply && !/Draft revision \d+ is published/.test(reply.text)) {
      const mapWord = draft.hasInitiative ? 'an initiative map with epic maps' : 'an epic map';
      reply.text += `${session.runner === 'local-stand-in' ? ' The local stand-in drafted' : ' I drafted'} ${draft.epicCount} epic${draft.epicCount === 1 ? '' : 's'} and ${mapWord} for the team. Draft revision ${draft.revision} is published.`;
    }
    this.save();
    return session;
  }

  drop(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.save();
  }

  get(sessionId: string): ArchieSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  listForProduct(productId: string, actor: string): ArchieSession[] {
    return [...this.sessions.values()].filter((s) => s.productId === productId && s.actor === actor);
  }
}
