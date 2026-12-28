<!-- rule-owner: dale -->
# Work online

Standing rule: work happens online. GitHub is the system of record. A local folder is only a working cache.
Approved on Dec 20, 2026 for this repo ([#23](https://github.com/BeerCanLabs/bcl-fleet/issues/23)).

These rules hold for every product, every harness and every agent. No configuration can turn them off.
See also [hard-rules.md](hard-rules.md).

## The rules

1. **Committed means pushed.** Branches, epic maps, stories, review rounds, rule changes and work in progress
   are pushed as they happen, not at the end. A coder pushes after its first commit and after every fix round,
   and opens a draft pull request on the first push.
2. **Issues are the backlog.** Every epic and story is a GitHub issue in the target repo. A local folder is only
   a working cache. Decisions, blocked items and handoff notes go on the issue or pull request they concern.
3. **A project board shows the work.** Every epic and story is an item on the product's project board, and every
   item moves on it as the work moves.
4. **Readable by the product team.** Boards, issues and pull requests are readable by the product team and
   written in plain words.
5. **Resumable from GitHub alone.** Each issue and pull request says what is done, what is next and where the
   branch is, so a fresh session with no local files can continue from GitHub alone.
6. **No silent local-only fallback.** If there is no remote or no permission to push, stop and ask. Never fall
   back to local-only.

## Board columns
<!-- rule-for: flow, cody -->

A backlog item is in exactly one of five states. The board's status option names belong to the adopter's board;
the fleet maps them and never renames them ([phases.md](phases.md), [skills/board-ops](../skills/board-ops/skill.yaml)).

| State | Means |
|---|---|
| Not Ready | Does not meet the Definition of Ready. Not built. |
| Ready | Meets the Definition of Ready; dependencies satisfied or stubbed. |
| In Progress | A coder owns it; a branch exists and is pushed. |
| In Review | A pull request is open and in the reviewer and jury loop, or is clean and waiting to merge. |
| Done | Meets the Definition of Done. |

Only Flo (or the harness when it dispatches) moves items. During a run, every item's board column matches its
real state. A send-back keeps the item In Review. A reworked story that fails readiness goes back to Not Ready.
A blocked item stays where it is, gets a `blocked` label, and posts a plain-words decision brief on the issue.

Default mapping when the adopter has not named other columns:

| State | Typical board column |
|---|---|
| Not Ready | Backlog |
| Ready | Ready |
| In Progress | In progress |
| In Review | In review |
| Done | Done |

## Handoff note

Each issue and pull request carries a short note in plain words:

- **Done:** what is finished
- **Next:** what the next session should do
- **Branch:** the branch name, or `none` if no branch exists yet

Template: [templates/handoff.md](templates/handoff.md). Flo writes the note on the issue after each coder
session. Cody keeps the same three lines current on the pull request.

## Resume

A new session with no local files resumes a run from GitHub alone: the issue, the pull request, the pushed
branch, the board column, and the handoff note. If those records disagree, the session stops and asks. It does
not invent state from a missing local cache.

## Nowhere to push

Before any commit that is meant to last, the agent checks that a remote exists and that its identity can push.
If either check fails, the agent stops that step, reports `push_unavailable`, and asks. It does not keep
working in a local-only copy.

## Reference checker
<!-- rule-for: none -->

A harness-neutral checker lives in the portal package (`portal/src/workonline/`, CLI:
`node portal/src/workonline/cli.ts`). Any harness may reimplement it; this file is the contract.
