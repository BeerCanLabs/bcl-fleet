// Flo gating on a qa-result (process/qa-contract.md).
// Pass → move the story to review. Fail → send the story back to Cody with the failing criteria listed, or stop the
// story when that was its last failed attempt (process/review-loop.md). It judges one result: the caller gives the count.
// Flo's packaged tool reads the count from GitHub; a caller that gives none gets no stop.

import type { ProductConfig } from '../config/schema.ts';
import type { Attempts } from '../review/loop.ts';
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
