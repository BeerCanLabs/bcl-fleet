# Review loop fixes (issues #19 and #20)

Process source of truth: [`process/review-loop.md`](../process/review-loop.md) and
[`process/severity-rubric.md`](../process/severity-rubric.md).

This note is the design for the reference gate in `portal/src/review/loop.ts`.

## Owner decision (#20)

Rev (or a juror) marks a finding `owner-decision` when only the product owner can settle it. The gate never
counts that finding as a send-back. Cody writes the safe placeholder and lists the question on the pull
request. Merge proceeds on a clean bug/blocker verdict plus green CI. Flo's digest is where the owner sees
the question.

## Contradicting rounds (#19)

The gate compares this round's findings with the previous round. Same file, same rule, opposite `change`
token: stop spending rounds, apply the safe default, record an owner question. Same change is not a
contradiction.

## Blocked stories (#19)

Before blocking, retry a truncated or failed coder reply once, and refuse to block while an open pull request
exists for the story.

## One limit for every failure

Review send-backs, QA failures and juror errors share `review.max_retry_loops` (5). `countAttempts` in
`portal/src/review/loop.ts` and `count` in `skills/review/fleet_attempts.py` run the same cases. The tools
`board_ops_attempts` and `review_attempts` read the records on every pull request that closes the story, so the count
does not depend on an agent's memory. A record counts when an app installed on the repo, or a person who may write to
it, posted it. A failed QA run leaves the record `fleet-qa-result` in the comment that `flow_ops_record_qa` posts.
`flow_ops_sync_stop` posts why a story stopped, once, and sets the label `blocked` or takes it off.
A comment from a person who may write to the repo restarts a stopped story, and so does their go: `flow_ops_next_step`
writes it down (`fleet-next-step` with the step `story_goes_on` and the time of the go). Only such a record of an app or
an agent account counts, and only for a go after the last failure.

The story's pull requests are those by an app or a person who may write to the repo that close it, or that close no story
and name it in their text (or did once). A stranger's pull request never joins it, and neither does one that only someone
else's comment links. A comment restarts the story only on the story itself or on a pull request that closes it. When a pull request closes several, the story is the one named with `Closes`. A pull request that
belongs to no story is counted alone, with a warning.
A stop is recorded (`fleet-story-stopped`), so raising the limit later does not bring back failures from before a restart.

Limits to know: whoever may edit or delete a comment on GitHub can change the count. Lowering the limit judges old comments
by the new one. The agents must act as GitHub Apps: an agent on a plain user account is told apart from a person only once
it has posted a record. For the same reason a person who posts such a record by hand cannot restart that story. The portal's `POST /api/qa/gate` cannot read
GitHub: the caller passes the story's attempts (`attempt_events`; a QA failure has the id `qa:<pr>:<head_sha>`), the portal counts them against the product's limit, and it holds a
result that comes without them. `portal/src/qa/cli.ts` and the local loop in `qa/` judge one result and do not know the count.

## Out of scope here

Jury synthesis, pin-only pull requests, and per-product juror-count settings are other slices. This gate
consumes already-classified findings and previous-round state.
