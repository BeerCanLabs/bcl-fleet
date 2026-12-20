<!-- rule-owner: agent -->
# Severity rubric

Shared by Rev, the jurors, and the DoR checker. Every finding carries exactly one class. Keep thresholds for
`blocker` and `bug` live in [tunables.md](tunables.md) and [quality-dial.md](quality-dial.md). `nit` never
blocks. `owner-decision` never sends the pull request back ([review-loop.md](review-loop.md)).

## blocker

The change must not merge as written: it breaks the build, a required check, security, data integrity, or an
acceptance criterion, or it does the wrong thing entirely.

Examples:

- A secret or token is committed, or a credential is logged.
- An acceptance criterion in the story has no implementation or its test fails.

## bug

The change works in the main case but is wrong in a way a user, operator or later story would hit: incorrect
behavior, an unhandled edge case, or docs that contradict the code or an approved decision.

Examples:

- A vote tally accepts 2 votes when exactly 3 are required.
- A doc says the product team merges pull requests when the approved process says Flow merges clean pull requests.

## nit

The change is correct; the finding would improve naming, wording, structure or consistency without changing
behavior.

Examples:

- A diagram node combines two process steps that the text lists separately.
- A paragraph sits in the Definition of Done when it belongs in the workflow.

## owner-decision

Only the product owner can settle the question. The code can ship with a safe placeholder. This class is not a
bug and not a blocker.

Examples:

- Whether an unauthenticated endpoint is intended.
- Which owner-only field value the product should use.
- Two review rounds asked for opposite changes on the same file and rule, and no agent can pick the winner.
