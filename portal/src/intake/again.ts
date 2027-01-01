// Archie's run ended without what was asked for: the portal starts him again by itself, at most twice, and only then asks a
// person (docs/archie-intent-map.md, section 12, "When an answer does not come"). The count is on the run's own record, so a
// restart does not begin again, and while a new start is due the record says `queued`, so nothing else is started beside it.

import { isUnfinished } from '../fleet/run-watch.ts';
import { keptText } from '../secrets/kept.ts';

export const MOST_TRIES = 3;
/** How long a start that the factory does not take just now is asked for again, before a person is asked. */
export const MOST_REFUSED_MS = 60 * 60_000;

export interface Again {
  /** Which try this is, from 2. */
  try: number;
  /** What was wrong with the one before. Archie is told. */
  wrong: string;
  /** The run before, which names this start: two portals on one data folder ask for the same one. */
  after: string;
  /** He is not started for it yet. */
  waits?: true;
  /** Since when the factory has not taken this start, though somebody was there to ask for it. */
  refused?: string;
}

interface Tried { state: string; runId: string; progress: string; failure?: string; watch?: unknown; again?: Again }

/** A new start of Archie is due. */
export const waitsForStart = (run: { again?: Again }): boolean => Boolean(run.again?.waits);

/** What a person is told while he is at a later try, with a space before it. */
export function againText(run: { state: string; again?: Again }): string {
  if (!run.again || !isUnfinished(run.state)) return '';
  return run.again.try === 2 ? ' It did not work out the first time, so the portal has him do it again by itself: second try.'
    : ' It did not work out twice, so the portal has him do it again by itself: third and last try.';
}

/** The record after a try that failed: due for the next one, or `failed` as it is when there is none left. */
export function orAgain<T extends Tried>(failed: T, wrong: string, on: boolean | undefined): T {
  const tries = failed.again?.try ?? 1;
  if (!on) return failed;
  if (tries >= MOST_TRIES) {
    const text = ` He tried ${MOST_TRIES} times.`;
    return { ...failed, progress: failed.progress + text, ...(failed.failure ? { failure: failed.failure.startsWith(failed.progress) ? failed.progress + text + failed.failure.slice(failed.progress.length) : failed.failure + text } : {}) };
  }
  const { failure: _f, watch: _w, ...rest } = failed;
  const next = { ...rest, runId: '', state: 'queued', again: { try: tries + 1, wrong: keptText(wrong.replace(/\s+/g, ' ').trim(), 1500, 'What was wrong'), after: failed.runId, waits: true as const } };
  return { ...next, progress: `Archie is started again in a moment.${againText(next)} What was wrong: ${next.again.wrong.replace(/[.]?$/, '.')}` } as unknown as T;
}

/** The factory's own words when an agent has used all its steps. They are no answer. */
export const gaveUp = (text: string): boolean => /\bcould not finish\b[^.]{0,80}\bsteps I am allowed\b/i.test(text);
export const OUT_OF_STEPS = 'he used all the steps he is allowed before he was done';
