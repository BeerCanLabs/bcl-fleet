<!-- rule-owner: agent -->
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

## Rev quality gate (see docs/rev-flip.md)
<!-- rule-owner: dale -->

A story pull request is reviewed in two passes. Jurors raise findings; Rev merges and tallies. No jury reviews
Rev's own review, because Rev does not review.

1. **Pass 1, review.** `review.juror_count` jurors each review the pull request **directly** and independently
   against the story and [severity-rubric.md](severity-rubric.md), each producing its own findings. No juror sees
   another juror's findings. When the count is 0, Rev reviews alone. Jurors use `review.juror_model_tier`; Rev uses
   `review.rev_model_tier`.
2. **All jurors found nothing.** The round is clean. No merge vote runs. Rev approves the reviewed head when
   required checks are green.
3. **Merge.** Rev combines the juror lists into one list. Findings that describe the same problem become one
   finding. Rev adds nothing and drops nothing. The list handed to voters does not name which juror raised a
   finding. Severity is the majority's; on a tie, the higher severity.
4. **Pass 2, vote.** The same number of **new** jurors, not the pass 1 jurors, each vote keep or drop on every
   finding in the merged list, without seeing the other votes.
5. **Tally.** A blocker or bug is kept when keep votes meet `review.keep_threshold` for that severity. Nits are
   notes only and never block.
6. Clean (no kept blocker or bug) plus green CI: Rev approves on the reviewed head SHA. Otherwise the PR goes back
   to Cody.
7. **Later rounds.** After a send-back, jurors check that the previous kept findings are fixed and review only the
   lines changed since the previously reviewed head.
8. **Failed juror review.** A failed, timed-out or unusable review is asked once more, then replaced by another
   approved model. The panel never shrinks. If a full panel of usable reviews cannot be had, the round fails closed
   with `review-error` and no approval and no send-back.

The round report names, for each finding, who raised it, each vote, and who kept it.

## Epic review
<!-- rule-owner: dale -->

An epic that passes the rest of its readiness check is reviewed in the same two passes before the product team is
asked to approve it. Jurors review the epic text. Each finding names a section of the epic. Rev merges, new jurors
vote, and Rev tallies. A kept blocker or bug goes back to Archie. A clean round passes the epic to the team.
A story is not Ready until that epic has a clean review of its current text. Full design: `docs/rev-flip.md`.

## Merge gate
<!-- rule-owner: dale -->

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.
