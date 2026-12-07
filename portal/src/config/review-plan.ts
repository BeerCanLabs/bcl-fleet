// Reference planner for the Rev quality gate (docs/rev-flip.md §4).
// Every PR that enters the gate takes the same path: juror count comes only from review.juror_count.
// Diff size is used solely for the 60 KB (configurable) needs-split check, never to shorten the jury.
// dial: docs (docs-only PRs merge on green CI with no review) is a prior, separate rule and is not
// decided here; call this only for a PR that has already entered the review gate.

import type { ProductConfig } from './schema.ts';

export interface DiffStats {
  /** UTF-8 byte length of the formatted diff, headers included. */
  bytes: number;
  /** Changed-line count, if known. Ignored: line count does not change the plan. */
  lines?: number;
}

export type ReviewPlan =
  | { mode: 'needs-split' }
  | { mode: 'rev-alone'; jurors: 0 }
  | { mode: 'jury'; jurors: number };

export function reviewPlan(config: ProductConfig, diff: DiffStats): ReviewPlan {
  if (diff.bytes > config.review.diff_split_limit_bytes) return { mode: 'needs-split' };
  const n = config.review.juror_count;
  if (n === 0) return { mode: 'rev-alone', jurors: 0 };
  return { mode: 'jury', jurors: n };
}
