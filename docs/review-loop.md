# Review loop fixes (issues #19 and #20)

Process source of truth: [`process/review-loop.md`](../process/review-loop.md) and
[`process/severity-rubric.md`](../process/severity-rubric.md).

This note is the design for the reference gate in `portal/src/review/loop.ts`.

## Owner decision (#20)

Rev (or a juror) marks a finding `owner-decision` when only the product owner can settle it. The gate never
counts that finding as a send-back. Cody writes the safe placeholder and lists the question on the pull
request. Merge proceeds on a clean bug/blocker verdict plus green CI. Flow's digest is where the owner sees
the question.

## Contradicting rounds (#19)

The gate compares this round's findings with the previous round. Same file, same rule, opposite `change`
token: stop spending rounds, apply the safe default, record an owner question. Same change is not a
contradiction.

## Blocked stories (#19)

Before blocking, retry a truncated or failed coder reply once, and refuse to block while an open pull request
exists for the story. A person's comment on that pull request wakes the story and resets the round count.

## Out of scope here

Jury synthesis, pin-only pull requests, and per-product juror-count settings are other slices. This gate
consumes already-classified findings and previous-round state.
