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
3. **Readable by the product team.** Issues and pull requests are readable by the product team and
   written in plain words.
4. **Resumable from GitHub alone.** Each issue and pull request says what is done, what is next and where the
   branch is, so a fresh session with no local files can continue from GitHub alone.
5. **No silent local-only fallback.** If there is no remote or no permission to push, stop and ask. Never fall
   back to local-only.

## Blocked items
<!-- rule-for: flow, cody -->

A blocked item gets a `blocked` label and a plain-words decision brief on the issue.

## Handoff note

Each issue and pull request carries a short note in plain words:

- **Done:** what is finished
- **Next:** what the next session should do
- **Branch:** the branch name, or `none` if no branch exists yet

Template: [templates/handoff.md](templates/handoff.md). Flo writes the note on the issue after each coder
session. Cody keeps the same three lines current on the pull request.

## Resume

A new session with no local files resumes a run from GitHub alone: the issue, the pull request, the pushed
branch, and the handoff note. If those records disagree, the session stops and asks. It does
not invent state from a missing local cache.

## Nowhere to push

Before any commit that is meant to last, the agent checks that a remote exists and that its identity can push.
If either check fails, the agent stops that step, reports `push_unavailable`, and asks. It does not keep
working in a local-only copy.

## Reference checker
<!-- rule-for: none -->

A harness-neutral checker lives in the portal package (`portal/src/workonline/`, CLI:
`node portal/src/workonline/cli.ts`). Any harness may reimplement it; this file is the contract.
