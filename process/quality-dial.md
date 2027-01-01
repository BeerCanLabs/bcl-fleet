<!-- rule-owner: agent -->
<!-- rule-for: flow, rev -->
# Quality dial

The **written spec is the source of truth**: the story's acceptance criteria plus this file. Any harness, including
external ones (Claude Desktop, IDE agents), reads these files directly; nothing about the gate lives only in code.

## Dial positions

| Position | When | What runs |
|---|---|---|
| **standard** | Default | Rev quality gate (below) |
| **strict** | Security, auth, secrets, deploy or data paths (DoR security note) | Rev gate with every juror required (`min_juror_reviews` = `juror_count`) |

Every PR, including a docs-only change, takes this path. Juror count comes only from `review.juror_count` (`0` = Rev
reviews alone). There is no docs-only merge exception.

A pin-only pull request in the product's deploy repo is the one exception: Rev's pin check approves it with no
jurors, and a pin pull request with any extra change takes this jury path. See
[pin-pull-requests.md](pin-pull-requests.md).

## Rev quality gate (see docs/rev-flip.md)
<!-- rule-owner: dale -->
<!-- rule-for: rev -->

A story pull request is reviewed in two passes. Jurors raise findings; Rev merges and tallies. No jury reviews
Rev's own review, because Rev does not review.

1. **Pass 1, review.** `review.juror_count` jurors each review the pull request **directly** and independently
   against the story and [severity-rubric.md](severity-rubric.md), each producing its own findings. No juror sees
   another juror's findings. No juror is started before the required checks are green. When the count is 0, Rev reviews alone. Jurors use `review.juror_model_tier`; Rev uses
   `review.rev_model_tier`.
2. **All jurors found nothing.** The round is clean. No merge vote runs. Rev approves the reviewed head when
   required checks are green.
3. **Merge.** Rev combines the juror lists into one list. Findings that describe the same problem become one
   finding. Rev adds nothing and drops nothing. The list handed to voters does not name which juror raised a
   finding. When jurors disagree on the severity, the highest one wins.
4. **Pass 2, vote.** The same number of **new** jurors, not the pass 1 jurors, each vote keep or drop on every
   finding in the merged list, without seeing the other votes. When only nits remain there is no vote: a nit never
   blocks, so a vote could not change the outcome. The report still lists them (decided by Dale Sackrider, December 28, 2026).
5. **Tally.** A blocker or bug is kept when keep votes meet `review.keep_threshold` for that severity. Nits are
   notes only and never block. An `owner-decision` finding is not a bug:
    it never sends the pull request back and never blocks merge ([review-loop.md](review-loop.md)).
6. Clean (no kept blocker or bug, and no blocker found late on this head) plus green CI: Rev approves on the reviewed head SHA. Open owner questions do not withhold that approval. Otherwise the PR goes back
   to Cody.
7. **Later rounds.** After a send-back, jurors check that the previous kept findings are fixed and review only the
   lines changed since the previously reviewed head. A blocker found on an unchanged line is not voted on; it
   sends the pull request back like a kept one, and on the last attempt the jury votes on it before it can close the pull request ([severity-rubric.md](severity-rubric.md#a-blocker-found-late)).
8. **Failed juror review.** A failed, timed-out or unusable review is asked once more, then replaced by another
   approved model. The panel never shrinks. If a full panel of usable reviews cannot be had, the round fails closed
   with `review-error` and no approval and no send-back. It counts as one of the story's failed attempts
   ([review-loop.md](review-loop.md#when-a-story-stops)).

The round report names, for each finding, who raised it, each vote, and who kept it.
9. On a front-end story, Rev also requires a test that runs the page ([frontend.md](frontend.md)). Where the product deploys,
   Tessa checks the page in a real browser after the merge, and no finding asks for a browser run or a preview link
   on the PR. Where it does not, a missing preview link or browser check is a kept bug: the PR goes back to Cody.
10. When a kept finding contradicts the previous round (same file and rule, opposite change), the gate stops
    spending send-backs on it, applies the safe default, and records an open question for the owner
    ([review-loop.md](review-loop.md)).


## Epic review
<!-- rule-owner: dale -->
<!-- rule-for: flow, rev, archie -->

An epic that passes the rest of its readiness check is reviewed in the same two passes before the product team is
asked to approve it. Jurors review the epic text. Each finding names a section of the epic. Rev merges, new jurors
vote, and Rev tallies. A kept blocker or bug goes back to Archie. A clean round passes the epic to the team.
A story is not Ready until that epic has a clean review of its current text. Full design: `docs/rev-flip.md`.

## Merge gate
<!-- rule-owner: dale -->

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A pin-only pull request in the deploy repo may carry Rev's pin-check record in place
of a jury verdict ([pin-pull-requests.md](pin-pull-requests.md)). A pin-check approval never merges a pull request
outside the deploy repo. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.

**Required checks** are the ones branch protection, rulesets or `required_checks` in `sdlc.yaml` name. When a repo names
none, every check on the head must pass and there must be at least one.
