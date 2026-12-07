# Quality dial

The **written spec is the source of truth**: the story's acceptance criteria plus this file. Any harness, including
external ones (Claude Desktop, IDE agents), reads these files directly; nothing about the gate lives only in code.

## Dial positions

| Position | When | What runs |
|---|---|---|
| **docs** | PR changes only docs | Green CI merges; no review required |
| **standard** | Default for code PRs | Rev quality gate (below) |
| **strict** | Security, auth, secrets, deploy or data paths (DoR security note) | Rev gate with every juror required (`min_juror_reviews` = `juror_count`) |

## Rev quality gate (target design, see docs/rev-flip.md)

1. Three jurors on three different models review the PR diff **independently** against the story and the severity rubric, each producing its own findings.
2. Rev synthesizes: dedupes findings across jurors, keeps a finding by agreement (thresholds below), and writes one verdict.
3. Severity thresholds: blocker and bug kept when 2 of 3 jurors raise or confirm them; nits are notes only and never block.
4. Clean (no kept blocker or bug) plus green CI: Rev approves on the reviewed head SHA. Otherwise the PR goes back to Cody.

## Merge gate

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.
