<!-- rule-owner: agent -->
<!-- rule-for: flow, tessa -->
# QA contract (Tessa) and Flo gating

Tessa is the fleet QA engineer. She independently runs a story's acceptance criteria and reports one
structured result, **`qa-result`**. Flo acts on that result. Browser checks and load checks produce
evidence that fills the same result; they do not invent a second format.

This file is the source of truth for when Tessa runs and what she reports. The machine-readable
result is [`harness/schemas/qa-result.schema.json`](../harness/schemas/qa-result.schema.json).
The reference gate is `portal/src/qa/`.

## When Tessa runs

Tessa runs when Flo asks her to QA a story pull request. Flo emits `qa-requested` for that story,
repo, PR and head SHA. Tessa does not pick up work on her own.

**For a story of an approved map she tests after the merge**, where the product's CI/CD job deployed it (event `story-deployed`). A failure opens the
story again and Cody repairs it in a new pull request. It counts as a failed attempt like any other. A product that is not deployed has no such test.

A criterion that cannot be seen from outside (verified by a unit or integration test, or by hand) passes when the checks of the merged pull request are green: Rev
reviewed the test or the evidence there. A demo's own checks have passed when each of its stories passed.

On a request before the merge she:

1. Reads the Ready story and derives test cases from its acceptance criteria.
2. Runs those cases against the pull request head in a non-production environment: browser and UI
   checks for UI criteria, and smoke, load and performance checks for performance criteria.
3. Posts pass or fail per criterion, with evidence, on the pull request.
4. Returns one `qa-result` for that head. Browser evidence uses `kind: browser` or `screenshot`.
   Load evidence uses `kind: load` or `smoke`.

She never merges, deploys, edits the code under test, or judges Rev's review. The agent that
verifies never writes the code it verifies.

A new head SHA needs a new `qa-result`. Flo ignores a result whose `head_sha` is not the current
PR head.

## What Tessa reports

One `qa-result` object:

| Field | Meaning |
|---|---|
| `schema` | Always `qa-result` (the pinned shared-contract name). |
| `story` | Story issue number. |
| `repo` | `org/repo` of the pull request. |
| `pr` | Pull request number. |
| `head_sha` | 40-character git SHA of the head that was checked. |
| `overall` | `pass` only when every criterion is `pass`; otherwise `fail`. |
| `criteria` | One entry per acceptance criterion: `id`, `criterion`, `result` (`pass` or `fail`), and `evidence`. |

Each evidence item has a `kind` (`browser`, `load`, `smoke`, `log`, `screenshot`, or `other`), a
short `summary`, and an optional `ref` (test name, CI link, screenshot path, or log pointer).
Evidence never contains a secret.

`overall` is derived from the criteria: any `fail` makes the result `fail`. A result with no
criteria is invalid. Flo fails closed on a missing, malformed, or stale result: the story does
not move to review.

## What Flo does with the result
<!-- rule-for: flow, cody, tessa -->

Given a valid `qa-result` for the current head:

- **Pass.** Flo moves the story to review.
- **Fail.** Flo sends the story back to Cody and lists every failing criterion (`id`, `criterion`,
  and the evidence summaries). The failure is one of the story's failed attempts. When it is the last one,
  Flo stops the story instead and says why ([review-loop.md](review-loop.md#when-a-story-stops)).

Flo does not invent a pass from a missing result, a result for another SHA, or a result whose
`overall` disagrees with its criteria.

## Still open

These two decisions are **not** made in this contract. They stay unset until a person decides
them. Product configuration may hold a value once it is decided; code ships no default that
pretends the decision is already made. See [tunables.md](tunables.md).

| Open question | Config key | Until decided |
|---|---|---|
| Where QA sits relative to review | `qa.relative_to_review` | `null`. Allowed values once chosen: `before-review`, `after-review`, `parallel`. |
| Which model Tessa runs on | `qa.model_tier` | `null`. The instance picks the model id after a tier is chosen. This contract names no model. |

## Shared name

Parallel slices of epic #21 use the pinned name **`qa-result`**: pass/fail per acceptance criterion
with evidence. Browser checks and load checks write into that shape. They do not publish a
separate result type for Flo to interpret.
