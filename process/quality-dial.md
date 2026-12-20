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
   severity (see docs/rev-flip.md). Nits are notes only and never block.
4. Clean (no kept blocker or bug) plus green CI: Rev approves on the reviewed head SHA. Otherwise the PR goes back
   to Cody.
5. On a front-end story, Rev also requires a visual or browser check and a preview link in the PR body
   ([frontend.md](frontend.md)). A missing preview or visual check is a kept bug: the PR goes back to Cody.

## Merge gate
<!-- rule-owner: dale -->

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.
