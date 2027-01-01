// What the chat about an idea answers over HTTP. The page and a person's own AI use the same address: GET says how the
// chat stands and what may be done next, POST does it (docs/archie-intent-map.md, section 12).

import { heldUpText, isHeldUp, isUnfinished } from '../fleet/run-watch.ts';
import type { Product } from '../registry/product.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import { isLong } from '../setup/wake-message.ts';
import { againText } from './again.ts';
import type { ArchieRunRecord } from './factory-archie.ts';
import { ChatError, chatProblem, confirmedSummary, stepOf, whyEnded, type ChatStep, type IdeaChat, type IdeaChats, type KeptSummary } from './idea-chat.ts';

export type ChatAction = 'say' | 'confirm' | 'change' | 'retry' | 'new';
export type Answer = { status: number; body: Record<string, unknown> };

export interface IdeaChatView {
  productId: string;
  productName: string;
  step: ChatStep;
  /** What went wrong, in plain words. */
  problem?: string;
  /** What to know about a long chat. */
  note?: string;
  messages: Array<{ from: 'person' | 'flo'; who?: string; text: string; at: string; summary?: KeptSummary }>;
  /** What may be posted now as `action`. */
  actions: ChatAction[];
  /** Archie's work from the confirmed summary, and the maps he drew. */
  archie?: { state: string; text: string; maps: Array<{ title: string; href: string }> };
  teamId?: string;
}

const LONG = 'This chat is long. Flo may no longer read all of it: she then goes on from your first message, her last summary and the latest messages. For something else, start a new idea.';

export interface MapsOfRun { (run: ArchieRunRecord): Array<{ title: string; href: string }> }

function archieNow(run: ArchieRunRecord | null, starting: boolean, mapsOf: MapsOfRun): NonNullable<IdeaChatView['archie']> {
  if (starting) return { state: 'running', text: 'Archie is being started.', maps: [] };
  if (!run) return { state: 'failed', text: 'Archie has not got the summary yet. Press "Try again".', maps: [] };
  if (isHeldUp(run)) return { state: run.state, text: `${heldUpText(run, 'Archie')} Your summary is kept. Press "Try again".`, maps: [] };
  if (isUnfinished(run.state)) return { state: run.state, text: `Archie is drawing your map. It will be on this page.${againText(run)}`, maps: [] };
  if (run.state === 'succeeded') {
    const maps = mapsOf(run);
    return { state: run.state, text: maps.length ? 'Archie has drawn your map. Open it, ask him about it, and have him change it.' : run.progress, maps };
  }
  if (run.state === 'unknown') return { state: run.state, text: run.progress, maps: [] };
  return { state: run.state, text: run.runId ? `Archie could not draw the map this time. ${whyEnded(run)} Your summary is kept. Press "Try again".` : run.failure ?? run.progress, maps: [] };
}

export function ideaChatView(product: Product, chat: IdeaChat | null, o: { chats: IdeaChats; archieRun: (session: string) => ArchieRunRecord | null; mapsOf: MapsOfRun }): IdeaChatView {
  const starting = o.chats.isStarting(product.productId);
  const at = stepOf(chat);
  const step = at === 'failed' && starting ? 'flo' : at;
  const session = chat && confirmedSummary(chat)?.archieSession;
  const failed = step === 'failed' || (step === 'archie' && !starting && o.chats.archieFailed(chat!));
  const actions: ChatAction[] = {
    start: ['say'], person: ['say', 'new'], summary: ['confirm', 'change', 'say', 'new'], flo: [], failed: ['retry', 'say', 'new'], archie: failed ? ['retry', 'new'] : ['new'],
  }[step] as ChatAction[];
  return {
    productId: product.productId, productName: product.name, step,
    ...(step === 'failed' ? { problem: chatProblem(chat!) } : {}),
    ...(chat && step !== 'archie' && isLong(chat.messages) ? { note: LONG } : {}),
    messages: (chat?.messages ?? []).map(({ summary, ...m }) => {
      const kept = summary === undefined ? undefined : chat!.summaries.find((s) => s.version === summary);
      return { ...m, ...(kept ? { summary: kept } : {}) };
    }),
    actions,
    ...(step === 'archie' ? { archie: archieNow(session ? o.archieRun(session) : null, starting, o.mapsOf) } : {}),
    ...(chat?.teamId ? { teamId: chat.teamId } : {}),
  };
}

/** Does one step of the chat for the person. */
export async function stepIdeaChat(chats: IdeaChats, product: Product, auth: FlowRunAuthorization, input: Record<string, unknown>): Promise<Answer | null> {
  try {
    if (input.action === 'say') await chats.say(product, auth, input.message);
    else if (input.action === 'new') await chats.say(product, auth, input.message, true);
    else if (input.action === 'confirm') await chats.confirm(product, auth, input.version);
    else if (input.action === 'change') await chats.change(product, auth, input.version);
    else if (input.action === 'retry') await chats.retry(product, auth);
    else throw new ChatError(400, 'validation_failed', 'action must be say, confirm, change, retry or new');
    return null;
  } catch (err) {
    if (err instanceof ChatError) return { status: err.status, body: { error: err.code, errors: [err.message] } };
    throw err;
  }
}
