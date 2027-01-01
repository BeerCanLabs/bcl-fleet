<!-- rule-owner: agent -->
<!-- rule-for: flow, rev -->
# Review loop: owner questions, contradicting rounds, blocked stories

The quality gate in [quality-dial.md](quality-dial.md) still sends a pull request back for a kept blocker or bug.
This file is the source of truth for findings no agent can settle, for rounds that undo each other, and for a
story that was blocked. A harness that behaves differently is wrong ([hard-rules.md](hard-rules.md)).

Reference implementation: `portal/src/review/loop.ts`. Skill contracts: `skills/review/`, `skills/tally/`,
`skills/open-questions/`.

One pull request is different: the one with which Flo saves an intent map that the product team approved in the
Product Portal, and nothing else. The team decided what is in that map, and it is locked. On it a `bug` counts as a
`nit`: it is written in the report, and the work goes on. Only a `blocker` still goes back, to the product team.
The review of an epic with such a map counts the same for what it finds in the map. What it finds in the epic's own
text or in its stories is sent back as usual. When the team answers a blocker in the map with "the map stays"
in a comment on the epic, nothing in the map holds the epic any more.

## Finding classes
<!-- rule-for: flow, rev, cody -->

Every review finding carries exactly one class:

| Class | Meaning | Sends the PR back? | Blocks merge? |
|---|---|---|---|
| `blocker` | Must not merge as written | yes, when kept | yes, when kept |
| `bug` | Wrong in a way a user or later story would hit | yes, when kept | yes, when kept |
| `nit` | Correct; wording or structure only | never | never |
| `owner-decision` | Only the product owner can settle it | **never** | **never** |

An `owner-decision` is a question, not a defect. Examples: whether an unauthenticated endpoint is intended, or
which owner-only field value the product should use. Rev marks it separately from a bug. Jurors use the same
class. A finding that is really a bug stays a bug.

## Owner-decision path
<!-- rule-for: flow, rev, cody -->

1. Rev records the finding as `owner-decision` and does **not** send the pull request back for it.
2. Cody applies the **safe placeholder** the schema or the finding names (an explicit open / TBD / fail-closed
   value) and lists the question in the pull request body under `## Open questions`.
3. When the head has no kept blocker or bug and CI is green, Rev approves. The pull request **can merge**.
4. Only the open question waits for a person. Flo puts it on the owner **digest**. Answering the digest does
   not reopen a merged pull request; the owner files follow-up work if the placeholder must change.
5. A later round must not send the pull request back for the same file and rule. The review loop between Cody
   and Rev on a question no agent can answer stops.

Nits stay notes. Kept blockers and bugs still send the pull request back.

## Contradicting rounds
<!-- rule-for: flow, rev, cody -->

A finding **contradicts** the previous round when it names the **same file and the same rule** and asks for the
**opposite change** (for example `require-auth` after the last round asked for `allow-unauthenticated`, or the
reverse of the fix Cody just made).

When that happens the gate:

1. Stops spending send-backs on that file and rule.
2. Applies the safe default (the finding's `safe_placeholder`, otherwise the fail-closed placeholder for that
   rule, otherwise `TBD`).
3. Records an open question for the owner, listed on the pull request and on the digest.
4. Does not increment `send_backs` for that contradiction.

The same file and rule with the **same** change is not a contradiction; a kept blocker or bug still sends back.

## Carrying questions between rounds
<!-- rule-for: rev -->

Every round is given the questions earlier rounds left open, and its report on the pull request lists the ones it did not
raise again. Rev passes the `open_questions` a round returned to the next round, without those the owner has answered.

## Digest
<!-- rule-for: flow -->

Flo keeps one digest of open questions per product. Each entry names the story, the pull request, the file,
the rule, the question, and the placeholder in use. The digest is how a person sees questions that survived
merge. It holds no secrets.

## Blocked stories
<!-- rule-for: flow, cody -->

A story is **blocked** only after the gate has decided it cannot proceed. Before that decision:

1. If Cody's reply was truncated or failed, the gate **retries that reply once**. A second truncated or failed
   reply may proceed to the block check.
2. The gate **checks for an open pull request** for the story. An open pull request means the story is not
   blocked: work continues on that pull request (review, send-back, or merge). Blocking while an open pull
   request exists is a bug.

A comment from someone on the team wakes a blocked story in the same way as a stopped one (below).

## When a story stops
<!-- rule-owner: dale -->
<!-- rule-for: flow, rev, cody, tessa -->

Decided by Dale Sackrider, December 28, 2026.

- **One limit for every kind of failure.** Review send-backs, QA failures and juror errors (a review round that started
  jurors and ended without a verdict) count together. The story stops at the failed attempt with number
  `review.max_retry_loops`: 5 by default, and each product can change it.
- **The count belongs to the story.** A new pull request for the same story goes on with it. It is read from the
  records on the story's pull requests, so no agent keeps it.
- **A stopped story says why.** Flo posts how many attempts of each kind failed and adds the `blocked` label. No agent
  works on that story. Other stories carry on. This holds even when its pull request is still open.
- **A comment from someone on the team, or telling Flo to go, restarts it with a fresh count.** A go counts when it is
  given after the last failure: Flo writes it on the pull request before she wakes anyone, and only such a record of an
  agent counts. A comment counts on the pull request or on the story. The team
  is a person who may write to the repo. It has to be a normal comment, not a review or a reply inside one. A comment from anyone else, or from an agent or app, changes nothing, and
  neither does any comment before the story stops.

A round that starts no juror (checks not green, `needs-split`) is not an attempt. A stopped story is not merged.

## What this file does not change
<!-- rule-for: none -->

Juror count, keep thresholds, pin-only pull requests, and per-product quality settings stay
in their own specs. This file only adds the owner-question path, the contradiction stop, the blocked-story
pre-block checks, and when a story stops.
