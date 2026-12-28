// Flo gating on a qa-result (process/qa-contract.md).
// Pass → move the story to review. Fail → send the story back to Cody with the failing criteria listed, or stop the
// story when that was its last failed attempt (process/review-loop.md). `gateQaResult` judges one result with the count
// it is given; `gateCountedQaResult` counts first, with the count every other gate uses, and holds a result without it.

import { DEFAULTS, type ProductConfig } from '../config/schema.ts';
import { type AttemptEvent, type Attempts, countAttempts } from '../review/loop.ts';
import { checkQaResult, failingCriteria, type QaCriterion, type QaResult } from './result.ts';

export interface FailingCriterion {
  id: string;
  criterion: string;
  evidence: QaCriterion['evidence'];
}

export type QaGateDecision =
  | {
      action: 'move-to-review';
      story: number;
      repo: string;
      pr: number;
      head_sha: string;
      /** Set when the caller named no product, so the default limit was used. */
      limit_note?: string;
    }
  | {
      action: 'send-back-to-cody' | 'stop-story';
      story: number;
      repo: string;
      pr: number;
      head_sha: string;
      failing_criteria: FailingCriterion[];
      /** The story's failed attempts, this one included, when the caller counted them. */
      failed_attempts?: number;
      limit?: number;
      limit_note?: string;
      /** Set on stop-story. */
      why?: string;
    }
  | {
      action: 'hold';
      reason: string;
      errors: string[];
    };

export interface QaGateInput {
  result: unknown;
  /** When set, a result for any other SHA is held (fail closed). */
  current_head_sha?: string;
  /** The story's failed attempts (countAttempts), a failure of this result included. */
  attempts?: Attempts;
  /** Names the product's limit when the caller has not counted. */
  config?: ProductConfig;
}

function listFailing(result: QaResult): FailingCriterion[] {
  return failingCriteria(result).map((c) => ({
    id: c.id,
    criterion: c.criterion,
    evidence: c.evidence,
  }));
}

/** Flo's action on one qa-result. Missing, invalid, or stale results never move the story to review. */
export function gateQaResult(input: QaGateInput): QaGateDecision {
  const checked = checkQaResult(input.result);
  if (!checked.ok || !checked.result) {
    return { action: 'hold', reason: 'qa_result_invalid', errors: checked.errors };
  }
  const result = checked.result;
  if (input.current_head_sha && input.current_head_sha !== result.head_sha) {
    return {
      action: 'hold',
      reason: 'qa_result_stale',
      errors: [`head_sha ${result.head_sha} is not the current head ${input.current_head_sha}`],
    };
  }
  const { attempts } = input;
  if (result.overall === 'pass') {
    if (attempts?.stopped) return { action: 'hold', reason: 'story_stopped', errors: [attempts.why ?? ''] };
    return {
      action: 'move-to-review',
      story: result.story,
      repo: result.repo,
      pr: result.pr,
      head_sha: result.head_sha,
    };
  }
  return {
    action: attempts?.stopped ? 'stop-story' : 'send-back-to-cody',
    story: result.story,
    repo: result.repo,
    pr: result.pr,
    head_sha: result.head_sha,
    failing_criteria: listFailing(result),
    ...(attempts ? { failed_attempts: attempts.failed_attempts, limit: attempts.limit, ...(attempts.stopped ? { why: attempts.why } : {}) } : input.config ? { limit: input.config.review.max_retry_loops } : {}),
  };
}

const FAILURES = ['review', 'qa', 'juror'];

function isAttemptEvent(value: unknown): value is AttemptEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  if (e.id !== undefined && typeof e.id !== 'string') return false;
  return e.kind === 'stop' || (e.kind === 'comment' && typeof e.team === 'boolean') || FAILURES.includes(String(e.kind));
}

/**
 * The gate of `POST /api/qa/gate`. The portal cannot read GitHub, so the caller passes what happened to the story, in time
 * order, and the portal counts it against the product's limit. Without that nothing is decided: a story past its limit
 * would otherwise go on. A failure of this result is added here, and counts once when the list has it already.
 */
export function gateCountedQaResult(input: Omit<QaGateInput, 'attempts'> & { attempt_events?: unknown }): QaGateDecision {
  const checked = checkQaResult(input.result);
  if (!checked.ok || !checked.result) return gateQaResult(input);
  const { attempt_events: events } = input;
  if (!Array.isArray(events) || !events.every(isAttemptEvent)) {
    return {
      action: 'hold',
      reason: 'attempts_not_counted',
      errors: ['attempt_events is required: the story\'s failed attempts, stops and comments in time order, [] when there are none. Each is {kind: review|qa|juror, id?}, {kind: comment, team} or {kind: stop}. A QA failure has the id qa:<pr>:<head_sha>, so it counts once'],
    };
  }
  const { pr, head_sha, overall } = checked.result;
  const all: AttemptEvent[] = overall === 'fail' ? [...events, { kind: 'qa', id: `qa:${pr}:${head_sha}` }] : events;
  const decision = gateQaResult({ ...input, attempts: countAttempts(all, (input.config ?? DEFAULTS).review.max_retry_loops) });
  return input.config || decision.action === 'hold' ? decision : { ...decision, limit_note: `No productId was given, so the default limit of ${DEFAULTS.review.max_retry_loops} was used.` };
}
