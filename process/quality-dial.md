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

1. `review.juror_count` jurors review the PR diff **directly** and independently against the story and the severity
   rubric, each producing its own findings. When the count is 0, Rev reviews alone. Jurors use
   `review.juror_model_tier`; Rev uses `review.rev_model_tier`.
2. Rev synthesizes: dedupes findings across jurors, applies `review.keep_threshold` by severity, and writes one
   verdict.
3. A blocker or bug cluster is kept when the number of jurors who raised it meets `review.keep_threshold` for that
   severity (see docs/rev-flip.md). Nits are notes only and never block. An `owner-decision` finding is not a bug:
   it never sends the pull request back and never blocks merge ([review-loop.md](review-loop.md)).
4. Clean (no kept blocker or bug) plus green CI: Rev approves on the reviewed head SHA. Open owner questions do
   not withhold that approval. Otherwise the PR goes back to Cody.
5. When a kept finding contradicts the previous round (same file and rule, opposite change), the gate stops
   spending send-backs on it, applies the safe default, and records an open question for the owner
   ([review-loop.md](review-loop.md)).

## Merge gate
<!-- rule-owner: dale -->

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.
