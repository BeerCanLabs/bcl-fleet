// The chat about an idea: a person tells Flo what they need, Flo asks a few questions and writes a short summary, and
// only a summary the person confirmed starts Archie (docs/archie-intent-map.md, section 12). The conversation and its
// summaries belong to the product and are kept on disk under the portal data folder. No token is ever on a record.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import { heldUpText, isHeldUp, isUnfinished, sameRun } from '../fleet/run-watch.ts';
import { parseDataFile } from '../kept-file.ts';
import type { FlowRunRecord, Product } from '../registry/product.ts';
import { assertNoSecrets, findSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import type { FactoryFlowRunner } from '../setup/factory-flow.ts';
import { ProductLock } from '../setup/product-lock.ts';
import { maybeOldSkills } from '../setup/skill-versions.ts';
import { gaveUp } from './again.ts';
import { jsonBlocks, resultTexts } from './archie-result.ts';
import type { ArchieRunRecord } from './factory-archie.ts';

/** What Flo understood, as the person confirms it. */
export interface IdeaSummary {
  title: string;
  who: string;
  can: string[];
  notIncluded: string[];
  doneWhen: string[];
}

export interface KeptSummary {
  /** Counts up over all chats of the product. */
  version: number;
  at: string;
  summary: IdeaSummary;
  confirmedBy?: string;
  confirmedAt?: string;
  /** The exact words Archie was given, and the Archie session they opened. */
  givenToArchie?: string;
  archieSession?: string;
}

export interface ChatMessage {
  from: 'person' | 'flo';
  /** The person who wrote it. */
  who?: string;
  text: string;
  at: string;
  /** The version of the summary this message shows. */
  summary?: number;
}

export interface IdeaChat {
  id: string;
  productId: string;
  /** The product's team on the factory. */
  teamId?: string;
  startedBy: string;
  startedAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  summaries: KeptSummary[];
  /** Flo's latest run, and how many messages she was given. */
  run?: FlowRunRecord;
  asked?: number;
}

export const MESSAGE_LIMIT = 4000;
export const ASK_WHAT_TO_CHANGE = 'What should I change?';

export class ChatError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class IdeaChatStore {
  private chats: IdeaChat[] = [];
  private readonly dataDir?: string;
  private noted = false;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
    if (!this.dataDir) return;
    const path = join(this.dataDir, 'idea-chats.json');
    try {
      this.chats = (parseDataFile(readFileSync(path, 'utf8'), path) as { chats?: IdeaChat[] }).chats ?? [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(): void {
    if (!this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    writeDataFileSync(join(this.dataDir, 'idea-chats.json'), JSON.stringify({ chats: this.chats }, null, 2));
    this.noted = false;
  }

  /** The product's chats, the oldest first. */
  list(productId: string): IdeaChat[] {
    return this.chats.filter((c) => c.productId === productId).map((c) => structuredClone(c));
  }

  /** The chat the product's team is in now. */
  current(productId: string): IdeaChat | null { return this.list(productId).at(-1) ?? null; }

  get(id: string): IdeaChat | null {
    const chat = this.chats.find((c) => c.id === id);
    return chat ? structuredClone(chat) : null;
  }

  /** With `note` it is kept in memory until the next save, for what a page view learnt about a run that goes on. */
  put(chat: IdeaChat, opts: { note?: boolean } = {}): IdeaChat {
    assertNoSecrets(chat);
    const next = { ...structuredClone(chat), updatedAt: new Date().toISOString() };
    const i = this.chats.findIndex((c) => c.id === chat.id);
    if (i < 0) this.chats.push(next); else this.chats[i] = next;
    if (opts.note) this.noted = true; else this.save();
    return structuredClone(next);
  }

  saveNoted(): void { if (this.noted) this.save(); }

  nextVersion(productId: string): number {
    return Math.max(0, ...this.chats.filter((c) => c.productId === productId).flatMap((c) => c.summaries.map((s) => s.version))) + 1;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const lines = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).map((x) => line(x, 300)).filter(Boolean).slice(0, 12);

/** An answer in plain words, without the JSON that was asked for. Undefined when there is some, also when it is damaged. */
export function plainAnswer(result: unknown): string | undefined {
  const text = resultTexts(result).map((t) => t.trim()).find(Boolean);
  return text && !gaveUp(text) && !jsonBlocks(text).some(isObj) && !/```json|^\s*\{|"(chat|answer|intentMap)"\s*:/i.test(text) ? text : undefined;
}

/** What Flo answered: a question or a summary. Plain words are a question, never a summary. Null when her answer holds neither. */
export function floAnswer(result: unknown): { question: string } | { summary: IdeaSummary } | null {
  const plain = plainAnswer(result);
  if (plain) return findSecrets(plain).length ? null : { question: keptText(plain, 2000, 'What Flo wrote') };
  const said = resultTexts(result).flatMap(jsonBlocks).filter(isObj).findLast((b) => isObj(b.chat))?.chat;
  if (!isObj(said) || findSecrets(said).length) return null;
  if (isObj(said.summary)) {
    const s = said.summary;
    const summary = { title: line(s.title, 120), who: line(s.who, 300), can: lines(s.can), notIncluded: lines(s.notIncluded), doneWhen: lines(s.doneWhen) };
    return summary.title && summary.who && summary.can.length && summary.doneWhen.length ? { summary } : null;
  }
  const question = typeof said.question === 'string' ? said.question.trim() : '';
  return question ? { question: keptText(question, 1000, 'What Flo asked') } : null;
}

/** The summary in the words Archie is given, and nothing else. */
export function summaryText(s: IdeaSummary): string {
  const list = (items: string[]) => items.map((i) => `- ${i}`).join('\n');
  return [`# ${s.title}`, `Who it is for: ${s.who}`, `What they can do:\n${list(s.can)}`, `Not included:\n${list(s.notIncluded.length ? s.notIncluded : ['Nothing was named'])}`,
    `Done when:\n${list(s.doneWhen)}`].join('\n\n');
}

const shownSummary = (chat: IdeaChat): KeptSummary | undefined => {
  const last = chat.messages.at(-1);
  return last?.summary === undefined ? undefined : chat.summaries.find((s) => s.version === last.summary);
};
export const confirmedSummary = (chat: IdeaChat): KeptSummary | undefined => chat.summaries.find((s) => s.confirmedAt);

/** `flo`: she is thinking. `person`: she waits for an answer. `summary`: a summary waits for a yes. `failed`: no answer came. `archie`: a summary was confirmed. */
export type ChatStep = 'start' | 'flo' | 'person' | 'summary' | 'failed' | 'archie';

export function stepOf(chat: IdeaChat | null): ChatStep {
  if (!chat?.messages.length) return 'start';
  if (confirmedSummary(chat)) return 'archie';
  if (chat.messages.at(-1)!.from === 'person') {
    // Without a run for the last message the portal stopped before it could ask her.
    return chat.run && chat.asked === chat.messages.length && isUnfinished(chat.run.state) && !isHeldUp(chat.run) ? 'flo' : 'failed';
  }
  return shownSummary(chat) ? 'summary' : 'person';
}

export interface IdeaChatDeps {
  store: IdeaChatStore;
  flow: Pick<FactoryFlowRunner, 'answerIdea' | 'watchAnswer'>;
  /** The product as it is stored now. */
  product: (id: string) => Promise<Product | null>;
  /** Hands the confirmed words to Archie, as a submitted PRD is. `before`: the session of an earlier try. */
  toArchie: (product: Product, words: string, auth: FlowRunAuthorization, before?: string) => Promise<{ session: { id: string } }>;
  archieRun: (session: string) => ArchieRunRecord | null;
  /** Marks a held-up run as left. */
  leaveArchie: (session: string) => void;
  now?: () => number;
}

const RETRY = ' Press "Try again".';
const NO_SUMMARY = 'There is no summary to answer now.';

/** One step of the chat at a time for each product. */
export class IdeaChats {
  private readonly d: IdeaChatDeps;
  private readonly turn = new ProductLock();
  /** Products whose Flo or Archie is being started now. */
  private readonly starting = new Set<string>();
  constructor(deps: IdeaChatDeps) { this.d = deps; }

  private at(): string { return new Date((this.d.now ?? Date.now)()).toISOString(); }

  current(productId: string): IdeaChat | null { return this.d.store.current(productId); }

  /** Someone's message is on its way to the factory now, so what is stored does not say yet that a run goes. */
  isStarting(productId: string): boolean { return this.starting.has(productId); }

  private async whileStarting<T>(productId: string, work: () => Promise<T>): Promise<T> {
    this.starting.add(productId);
    try { return await work(); } finally { this.starting.delete(productId); }
  }

  /** What the person said. The first message starts a chat; `fresh` starts one beside a chat that is there. */
  say(product: Product, auth: FlowRunAuthorization, message: unknown, fresh = false): Promise<IdeaChat> {
    return this.turn.run(product.productId, async () => {
      const text = typeof message === 'string' ? message.trim() : '';
      if (!text) throw new ChatError(400, 'message_required', 'Write a message first.');
      if (text.length > MESSAGE_LIMIT) throw new ChatError(400, 'message_too_long', `A message has at most ${MESSAGE_LIMIT} characters. A longer text can be uploaded as a PRD.`);
      if (findSecrets(text).length) throw new ChatError(400, 'secret_rejected', 'That looks like it holds a password or key, so it was not kept. Write it without.');
      const now = this.at();
      let chat = this.d.store.current(product.productId);
      const step = stepOf(chat);
      if (step === 'flo') throw new ChatError(409, 'flo_is_answering', 'Flo is still answering the last message. Wait for her.');
      // The same new idea sent twice, while it is not known whether Flo got it, is one chat.
      if (fresh && chat && step === 'failed' && chat.messages.length === 1 && chat.messages[0]!.text === text) return this.ask(product, auth, chat);
      if (fresh) {
        const left = chat && confirmedSummary(chat)?.archieSession;
        if (left) this.d.leaveArchie(left);
        chat = null;
      }
      else if (step === 'archie') throw new ChatError(409, 'already_confirmed', 'This summary is confirmed and Archie has it. Start a new idea to go on.');
      chat ??= { id: randomUUID(), productId: product.productId, startedBy: auth.principal, startedAt: now, updatedAt: now, messages: [], summaries: [] };
      chat.messages.push({ from: 'person', who: auth.principal, text, at: now });
      return this.ask(product, auth, this.d.store.put(chat));
    });
  }

  /** The summary that waits for an answer, when it is the one the person read. */
  private summaryOf(chat: IdeaChat, version: unknown): KeptSummary {
    const summary = stepOf(chat) === 'summary' ? shownSummary(chat) : undefined;
    if (!summary) throw new ChatError(409, 'no_summary', NO_SUMMARY);
    if (version !== summary.version) throw new ChatError(409, 'other_summary', `The summary is version ${summary.version} now. Read it, and answer that one.`);
    return summary;
  }

  /** "Change it": Flo asks what to change. Nothing goes to Archie. */
  change(product: Product, auth: FlowRunAuthorization, version: unknown): Promise<IdeaChat> {
    return this.turn.run(product.productId, async () => {
      const chat = this.d.store.current(product.productId);
      if (!chat) throw new ChatError(409, 'no_summary', NO_SUMMARY);
      this.summaryOf(chat, version);
      const now = this.at();
      chat.messages.push({ from: 'person', who: auth.principal, text: 'Change it', at: now }, { from: 'flo', text: ASK_WHAT_TO_CHANGE, at: now });
      return this.d.store.put(chat);
    });
  }

  /** "That's right": the summary is kept as confirmed, and Archie is started with exactly it. */
  confirm(product: Product, auth: FlowRunAuthorization, version: unknown): Promise<IdeaChat> {
    return this.turn.run(product.productId, async () => {
      const chat = this.d.store.current(product.productId);
      if (!chat) throw new ChatError(409, 'no_summary', NO_SUMMARY);
      const summary = this.summaryOf(chat, version);
      const now = this.at();
      Object.assign(summary, { confirmedBy: auth.principal, confirmedAt: now, givenToArchie: summaryText(summary.summary) });
      chat.messages.push({ from: 'person', who: auth.principal, text: 'That\'s right', at: now });
      return this.start(product, auth, this.d.store.put(chat));
    });
  }

  /** After a run that failed or was lost: the same message to Flo again, or the same confirmed summary to Archie. */
  retry(product: Product, auth: FlowRunAuthorization): Promise<IdeaChat> {
    return this.turn.run(product.productId, async () => {
      const chat = this.d.store.current(product.productId);
      if (chat && stepOf(chat) === 'failed') return this.ask(product, auth, chat);
      if (chat && stepOf(chat) === 'archie' && this.archieFailed(chat)) return this.start(product, auth, chat);
      throw new ChatError(409, 'nothing_to_retry', 'Nothing has failed, so there is nothing to try again.');
    });
  }

  archieFailed(chat: IdeaChat): boolean {
    const session = confirmedSummary(chat)?.archieSession;
    const run = session ? this.d.archieRun(session) : null;
    return !run || isHeldUp(run) || !(isUnfinished(run.state) || run.state === 'succeeded');
  }

  private async start(product: Product, auth: FlowRunAuthorization, chat: IdeaChat): Promise<IdeaChat> {
    const summary = confirmedSummary(chat)!;
    const { session } = await this.whileStarting(product.productId, () => this.d.toArchie(product, summary.givenToArchie!, auth, summary.archieSession));
    summary.archieSession = session.id;
    return this.d.store.put(chat);
  }

  private async ask(product: Product, auth: FlowRunAuthorization, chat: IdeaChat): Promise<IdeaChat> {
    const run = await this.whileStarting(product.productId, () => this.d.flow.answerIdea({ product, chatId: chat.id, messages: chat.messages, summary: chat.summaries.at(-1)?.summary, authorization: auth }));
    // The start may have made the product's team.
    const teamId = (await this.d.product(product.productId))?.factoryTeam?.id;
    return this.d.store.put({ ...chat, run, asked: chat.messages.length, ...(teamId ? { teamId } : {}) });
  }

  /**
   * The chat as it is now. Reads Flo's run while she has not answered, and keeps her answer once. What a `page` learnt about a
   * run that goes on is only noted, and the run `check` stores that itself.
   */
  refresh(productId: string, auth: FlowRunAuthorization, by: 'page' | 'check'): Promise<IdeaChat | null> {
    return this.turn.run(productId, async () => {
      const chat = this.d.store.current(productId);
      const run = chat?.run;
      if (!chat || !run || chat.asked !== chat.messages.length || !(isUnfinished(run.state) || run.state === 'unknown' || run.state === 'lost')) return chat;
      const seen = await this.d.flow.watchAnswer(run, auth);
      if (!seen.finished) return by === 'check' ? { ...chat, run: seen.run } : sameRun(seen.run, run) ? chat : this.d.store.put({ ...chat, run: seen.run }, { note: seen.run.runId === run.runId });
      const now = this.at();
      const { failure: _f, ...ended } = seen.run;
      if (seen.error !== undefined) return this.d.store.put({ ...chat, run: { ...ended, state: 'failed', progress: 'Flo\'s run ended without an answer.', failure: seen.error } });
      const answer = floAnswer(seen.result);
      if (!answer) return this.d.store.put({ ...chat, run: { ...ended, state: 'failed', progress: 'Flo\'s answer could not be read.', ...(run.skillsUnread ? { failure: maybeOldSkills('flow', 'Flo', 'chat').trim() } : {}) } });
      const { skillsUnread: _s, ...done } = ended;
      if ('question' in answer) chat.messages.push({ from: 'flo', text: answer.question, at: now });
      else {
        const version = this.d.store.nextVersion(productId);
        chat.summaries.push({ version, at: now, summary: answer.summary });
        chat.messages.push({ from: 'flo', text: 'Here is what I understood:', at: now, summary: version });
      }
      return this.d.store.put({ ...chat, run: { ...done, state: 'succeeded', progress: 'Flo answered.' } });
    });
  }
}

/** Why a run ended without a result. A bare state such as FAILED is the factory's word and says nothing to a person. */
export function whyEnded(run: { progress: string; failure?: string }): string {
  const why = run.failure && /\s/.test(run.failure.trim()) ? run.failure.trim() : '';
  const text = !why || why === run.progress ? run.progress : why.startsWith(run.progress) ? why : `${run.progress} ${why}`;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Why no answer came, in plain words for the person. */
export function chatProblem(chat: IdeaChat): string {
  const run = chat.asked === chat.messages.length ? chat.run : undefined;
  if (!run) return `Flo has not got your last message yet.${RETRY}`;
  if (run.state === 'lost') return `Flo's answer got lost: the factory no longer knows her run.${RETRY}`;
  if (run.state === 'unknown') return run.progress;
  if (isHeldUp(run)) return `${heldUpText(run, 'Flo')}${RETRY}`;
  if (!run.runId) return run.failure ?? run.progress;
  return `Flo could not answer this time. ${whyEnded(run)}${RETRY}`;
}
