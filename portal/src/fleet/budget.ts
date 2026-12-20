// Stated GitHub-call budget for one story start and one review round.
// Counts are independent of fleet size: the same at 1 repo and at 300 repos.
// Source of the invariant: process/scale.md.

/** GET sdlc.yaml + GET issue + PATCH issue. */
export const STORY_START_GITHUB_CALLS = 3;

/**
 * GET sdlc.yaml, GET pull, GET diff (Rev), GET diff once per juror, GET story,
 * GET checks, POST review. Juror count comes from the product config (default 3).
 */
export function reviewRoundGithubCalls(jurorCount: number): number {
  return 1 + 1 + 1 + jurorCount + 1 + 1 + 1;
}

export const DEFAULT_REVIEW_ROUND_GITHUB_CALLS = reviewRoundGithubCalls(3);

/** One recovery run lists open PRs once per repo of each product it is allowed to touch. */
export function recoveryGithubCalls(productsTouched: number, reposPerProduct: number): number {
  return productsTouched * reposPerProduct;
}
