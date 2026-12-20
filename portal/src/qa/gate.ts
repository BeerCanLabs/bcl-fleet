// Flow gating on a qa-result (process/qa-contract.md).
// Pass → move the story to review. Fail → send the story back to Cody with the failing criteria listed.
// Open tunables stay null until a person decides them; this gate does not invent those decisions.

import type { ProductConfig } from '../config/schema.ts';
import { DEFAULTS } from '../config/schema.ts';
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
      action: 'send-back-to-cody';
      story: number;
      repo: string;
      pr: number;
      head_sha: string;
      failing_criteria: FailingCriterion[];
      /** null while qa.failure_counts_toward_send_back_limit is unset. */
      counts_toward_send_back_limit: boolean | null;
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
  config?: ProductConfig;
}

function listFailing(result: QaResult): FailingCriterion[] {
  return failingCriteria(result).map((c) => ({
    id: c.id,
    criterion: c.criterion,
    evidence: c.evidence,
  }));
}

/** Flow's action on one qa-result. Missing, invalid, or stale results never move the story to review. */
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
  if (result.overall === 'pass') {
    return {
      action: 'move-to-review',
      story: result.story,
      repo: result.repo,
      pr: result.pr,
      head_sha: result.head_sha,
    };
  }
  const config = input.config ?? DEFAULTS;
  return {
    action: 'send-back-to-cody',
    story: result.story,
    repo: result.repo,
    pr: result.pr,
    head_sha: result.head_sha,
    failing_criteria: listFailing(result),
    counts_toward_send_back_limit: config.qa.failure_counts_toward_send_back_limit,
  };
}
