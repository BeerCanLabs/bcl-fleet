<!-- rule-owner: agent -->
<!-- rule-for: flow, ux-designer -->
# UX verdict on UI pull requests

When the optional UX Designer is configured, a pull request that changes a screen gets a **UX verdict** next to
Rev's code review. The UX Designer does not replace Rev, does not join the jury, and does not merge or deploy.

This file is the source of truth for the verdict path. Role definition and grooming criteria live in their own
slices. The pinned enablement key is `fleet.uxDesigner` (optional, off when unset or `null`; an object turns
the role on).

## When it runs

Flo wakes the UX Designer on `pr-opened` or `pr-updated` only when **both** hold:

1. `fleet.uxDesigner` is set (the role is configured for this fleet).
2. The pull request **changes a screen**: at least one changed path is a user-interface file (see the reference
   checker in `portal/src/ux/screen-change.ts`). Docs-only and server-only diffs do not qualify.

When `fleet.uxDesigner` is unset, Flo does not wake a UX Designer and the pull request follows today's review
path only. Rev still runs.

A non-screen pull request does not get a UX verdict, even when the role is configured.

## What the UX Designer runs
<!-- rule-for: ux-designer -->

On the current head SHA the UX Designer gathers four kinds of evidence, then scores the checklist:

| Evidence | What it proves |
|---|---|
| Browser tests | The changed screens can be exercised in a browser and the tests pass |
| Desktop screenshots | Each changed screen at a desktop viewport |
| Mobile screenshots | Each changed screen at a mobile viewport |
| Accessibility check | Names and labels, keyboard access, and contrast on the changed screens |

Missing evidence fails the matching checklist row. The verdict is never approve on an incomplete run.

## Checklist
<!-- rule-for: ux-designer -->

Every UX verdict scores these rows. A row fails when its evidence is missing or does not pass.

| Id | Row |
|---|---|
| `browser-tests` | Browser tests covering the changed screens |
| `desktop-screenshot` | Desktop screenshot of each changed screen |
| `mobile-screenshot` | Mobile screenshot of each changed screen |
| `accessibility` | Accessibility check (labels, keyboard, contrast) |

## Verdict

The UX Designer posts one verdict on the current head SHA, as its own identity, as a pull request comment
(not a GitHub `REQUEST_CHANGES` review, and not Rev's approval):

- **approve** when every checklist row passes.
- **changes requested** when any row fails. The comment lists each failed row and the evidence for that row.

The comment always states that Rev's code review is separate.

If the head moves during the run, the verdict is discarded and a new run starts on the new head.

## Alongside Rev, not instead
<!-- rule-for: flow, rev, ux-designer -->

- Rev is still woken and still runs the quality gate in [quality-dial.md](quality-dial.md). Juror count, synthesis,
  and Rev's approval are unchanged.
- A UX verdict is not a `review-outcome`. Flo does not treat it as Rev's verdict, does not start a jury round
  because of it, and does not count it toward `review.max_retry_loops`.
- The UX Designer never approves in place of Rev, never merges, and never deploys.

## Required or advisory is still open

Whether a UX verdict is required for merge or advisory is **undecided**. This path posts the verdict. It does
not add the verdict to the merge gate, and it does not declare the verdict optional. The merge gate stays
[quality-dial.md](quality-dial.md): green required checks plus Rev's approval on the current head from a
reviewer identity distinct from the author.

## Reference implementation
<!-- rule-for: none -->

`portal/src/ux/` plans the wake, scores the checklist, and formats the comment. The skill contract is
[`skills/ux-verdict/skill.yaml`](../skills/ux-verdict/skill.yaml).
