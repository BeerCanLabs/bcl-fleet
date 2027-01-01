// The talk with Archie on a draft map's page (docs/archie-intent-map.md, section 12). A turn is kept as a revision request
// (archie-revisions.ts), so it can not run beside comments that were sent, and its run is watched the same way.

import { heldUpText, isHeldUp, isUnfinished } from '../fleet/run-watch.ts';
import { findSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import { isLong } from '../setup/wake-message.ts';
import { againText } from './again.ts';
import type { ArchieRevisionRecord } from './archie-revisions.ts';
import { jsonBlocks, resultTexts } from './archie-result.ts';
import { plainAnswer, whyEnded } from './idea-chat.ts';

export const TALK_MESSAGE_LIMIT = 2000;
/** What Archie is given of a long talk: its end. */
export const TALK_TURNS = 30;

/** Said for him when he sent a map without a word. Whether it is another map is known only later. */
const MAP_ONLY = 'Here is the changed map.';
const SAME_MAP = 'Archie sent the map again, without a word about it.';
/** What he answered, as far as it is true: a map he only sent again is no changed one. */
const saidBy = (t: ArchieRevisionRecord): string => (t.answer === MAP_ONLY && !t.publishedRevision ? SAME_MAP : t.answer!);

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Archie's words, and the block with a map when there is one: that of his words, else the last. Plain words are an answer
 * without a map. Null when his answer has neither.
 */
export function talkAnswer(result: unknown): { answer: string; map?: Record<string, unknown> } | null {
  const blocks = resultTexts(result).flatMap(jsonBlocks).filter(isObj);
  const said = blocks.findLast((b) => typeof b.answer === 'string' && b.answer.trim());
  const withMap = (b: Record<string, unknown> | undefined) => (b && (isObj(b.intentMap) || b.kind === 'epic-map') ? b : undefined);
  const map = withMap(said) ?? blocks.findLast(withMap);
  const text = said ? (said.answer as string).trim() : map ? MAP_ONLY : plainAnswer(result);
  if (!text || findSecrets(text).length) return null;
  return { answer: keptText(text, 4000, 'What Archie answered'), ...(map ? { map } : {}) };
}

/** The talk so far as Archie is given it. */
export function talkFor(turns: ArchieRevisionRecord[]): Array<{ from: 'person' | 'archie'; text: string }> {
  return turns.slice(-TALK_TURNS).flatMap((t) => [{ from: 'person' as const, text: t.said! }, ...(t.answer ? [{ from: 'archie' as const, text: saidBy(t) }] : [])]);
}

export interface TalkMessage { from: 'person' | 'archie'; who?: string; text: string; at: string; revision?: number; href?: string; /** The portal's own word on what came of it. */ outcome?: string }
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

export function talkView(o: { productId: string; mapId: string; revision: number; locked: boolean; turns: ArchieRevisionRecord[]; busy: ArchieRevisionRecord | null; heldUp?: ArchieRevisionRecord; unconfirmed?: ArchieRevisionRecord | null; map?: unknown; teamId?: string }): TalkView {
  const last = o.turns.at(-1);
  const step = o.locked ? 'closed' : o.busy ? 'archie' : o.unconfirmed ? 'failed' : last && last.state !== 'succeeded' ? 'failed' : 'ready';
  const note = step === 'closed' ? 'This map is approved, so it does not change any more.'
    : step === 'archie' ? (o.busy!.said === undefined ? 'Archie is revising this map from the comments that were sent. Write to him when that is done.' : 'Archie is reading your message. His answer comes here by itself.') + againText(o.busy!)
      : o.unconfirmed ? unconfirmedProblem(o.unconfirmed)
      : step === 'failed' ? talkProblem(last!)
        : o.heldUp ? `${heldUpText(o.heldUp, 'Archie')} You can send the comments again, or write to him here.`
          : o.turns.length > TALK_TURNS ? 'This talk is long. Archie goes on from the map as it is now and the latest messages, and no longer reads all of it.'
            : o.turns.length && isLong([o.map, talkFor(o.turns)]) ? 'This talk is long, or the map is large. Archie goes on from the map as it is now and the latest messages, and may no longer read all of the talk.' : undefined;
  return {
    productId: o.productId, mapId: o.mapId, revision: o.revision, step, ...(note ? { note } : {}),
    messages: o.turns.flatMap((t) => [
      { from: 'person' as const, who: t.sentBy, text: t.said!, at: t.sentAt },
      ...(t.answer ? [{ from: 'archie' as const, text: saidBy(t), at: t.updatedAt, ...(t.publishedRevision
        ? { revision: t.publishedRevision, href: `/ui/products/${o.productId}/maps/${o.mapId}${t.publishedRevision === o.revision ? '' : `/revisions/${t.publishedRevision}`}` } : { outcome: 'This answer did not change the map.' }) }] : []),
    ]),
    actions: o.unconfirmed && step === 'failed' ? (o.unconfirmed.said === undefined ? [] : ['retry']) : step === 'ready' ? ['say'] : step === 'failed' ? ['say', 'retry'] : [],
    ...(o.teamId ? { teamId: o.teamId } : {}),
  };
}

/** Why only "Try again" is possible while Archie's start is not confirmed. */
function unconfirmedProblem(record: ArchieRevisionRecord): string {
  return record.said === undefined
    ? 'The factory did not confirm that Archie started on the comments that were sent, so he may be working on this map. Until that is clear, nothing new goes to him: press "Try again" by the comments.'
    : `${record.progress} Until then nothing new goes to him, no message and no comments: only "Try again".`;
}

function talkProblem(turn: ArchieRevisionRecord): string {
  if (turn.state === 'lost') return 'Archie\'s answer got lost: the factory no longer knows his run. The map is unchanged. Press "Try again".';
  if (turn.state === 'unknown') return turn.progress;
  if (isHeldUp(turn)) return `${heldUpText(turn, 'Archie')} The map is unchanged. Press "Try again".`;
  if (!turn.runId) return turn.failure ?? turn.progress;
  return `${whyEnded(turn)} Press "Try again".`;
}

export const mayRetry = (turn: ArchieRevisionRecord | undefined): boolean => Boolean(turn && turn.state !== 'succeeded' && (!isUnfinished(turn.state) || isHeldUp(turn)));
