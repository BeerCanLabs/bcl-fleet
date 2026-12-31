// The talk with Archie on a draft map's page (docs/archie-intent-map.md, section 12). A turn is kept as a revision request
// (archie-revisions.ts), so it can not run beside comments that were sent, and its run is watched the same way.

import { isUnfinished } from '../fleet/run-watch.ts';
import { findSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import { revisionPending, type ArchieRevisionRecord } from './archie-revisions.ts';
import { jsonBlocks, resultTexts } from './archie-result.ts';
import { whyEnded } from './idea-chat.ts';

export const TALK_MESSAGE_LIMIT = 2000;
/** What Archie is given of a long talk: its end. */
export const TALK_TURNS = 30;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Archie's words, and whether a map comes with them. Null when his answer has none that can be read. */
export function talkAnswer(result: unknown): { answer: string; withMap: boolean } | null {
  const block = resultTexts(result).flatMap(jsonBlocks).filter(isObj).findLast((b) => typeof b.answer === 'string' && b.answer.trim());
  if (!block || findSecrets(block.answer).length) return null;
  return { answer: keptText((block.answer as string).trim(), 4000, 'What Archie answered'), withMap: isObj(block.intentMap) };
}

/** The talk so far as Archie is given it. */
export function talkFor(turns: ArchieRevisionRecord[]): Array<{ from: 'person' | 'archie'; text: string }> {
  return turns.slice(-TALK_TURNS).flatMap((t) => [{ from: 'person' as const, text: t.said! }, ...(t.answer ? [{ from: 'archie' as const, text: t.answer }] : [])]);
}

export interface TalkMessage { from: 'person' | 'archie'; who?: string; text: string; at: string; revision?: number; href?: string }
export type TalkAction = 'say' | 'retry';

export interface TalkView {
  productId: string;
  mapId: string;
  /** The map's newest revision. */
  revision: number;
  /** `ready`: write to Archie. `archie`: he is answering, or revising the map from comments. `failed`: no answer came. `closed`: the map is approved. */
  step: 'ready' | 'archie' | 'failed' | 'closed';
  /** What goes on, or what went wrong, in plain words. */
  note?: string;
  messages: TalkMessage[];
  actions: TalkAction[];
  teamId?: string;
}

export function talkView(o: { productId: string; mapId: string; revision: number; locked: boolean; turns: ArchieRevisionRecord[]; latest: ArchieRevisionRecord | null; teamId?: string }): TalkView {
  const last = o.turns.at(-1);
  const step = o.locked ? 'closed' : revisionPending(o.latest) ? 'archie' : last && last.state !== 'succeeded' ? 'failed' : 'ready';
  const note = step === 'closed' ? 'This map is approved, so it does not change any more.'
    : step === 'archie' ? (o.latest!.said === undefined ? 'Archie is revising this map from the comments that were sent. Write to him when that is done.' : 'Archie is reading your message. His answer comes here by itself.')
      : step === 'failed' ? talkProblem(last!) : undefined;
  return {
    productId: o.productId, mapId: o.mapId, revision: o.revision, step, ...(note ? { note } : {}),
    messages: o.turns.flatMap((t) => [
      { from: 'person' as const, who: t.sentBy, text: t.said!, at: t.sentAt },
      ...(t.answer ? [{ from: 'archie' as const, text: t.answer, at: t.updatedAt, ...(t.publishedRevision
        ? { revision: t.publishedRevision, href: `/ui/products/${o.productId}/maps/${o.mapId}${t.publishedRevision === o.revision ? '' : `/revisions/${t.publishedRevision}`}` } : {}) }] : []),
    ]),
    actions: step === 'ready' ? ['say'] : step === 'failed' ? ['say', 'retry'] : [],
    ...(o.teamId ? { teamId: o.teamId } : {}),
  };
}

function talkProblem(turn: ArchieRevisionRecord): string {
  if (turn.state === 'lost') return 'Archie\'s answer got lost: the factory no longer knows his run. The map is unchanged. Press "Try again".';
  if (turn.state === 'unknown') return turn.progress;
  if (!turn.runId) return turn.failure ?? turn.progress;
  return `${whyEnded(turn)} Press "Try again".`;
}

export const mayRetry = (turn: ArchieRevisionRecord | undefined): boolean => Boolean(turn && turn.state !== 'succeeded' && !isUnfinished(turn.state));
