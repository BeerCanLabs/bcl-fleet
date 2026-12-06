# Quality dial

The **written spec is the source of truth**: the story's acceptance criteria plus this file. Any harness, including
external ones (Claude Desktop, IDE agents), reads these files directly; nothing about the gate lives only in code.

## Dial positions

| Position | When | What runs | Config overrides |
|---|---|---|---|
| **docs** | PR changes only docs | Green CI merges; no review required | `qualityDial: docs` |
| **standard** | Default for code PRs | Rev quality gate (below) | `qualityDial: standard` (default) |
| **strict** | Security, auth, secrets, deploy or data paths (DoR security note) | Rev gate with every juror required and no fast path | `qualityDial: strict` forces `juryCount: 3`, `juryThresholdBlocker: 2` |

See `process/product-config.md` and `process/runtime-config.md` for the complete list of runtime variables and defaults.

## Rev quality gate (target design, see docs/rev-flip.md)

1. Three independent jurors on three different models review the PR diff **independently** against the story and the severity rubric, each producing its own findings.
2. Rev synthesizes: dedupes findings across jurors, keeps a finding by agreement (thresholds below), and writes one verdict.
3. Severity thresholds (runtime config, see `process/runtime-config.md`):
   - **blocker:** kept when raised by >= `juryThresholdBlocker` jurors (default 2 of 3; strict dial requires 2)
   - **bug:** kept when raised by >= `juryThresholdBug` jurors (default 2 of 3)
   - **nit:** kept when raised by >= `juryThresholdNit` jurors (default 0, always notes-only)
4. Clean (no kept blocker or bug) plus green CI: Rev approves on the reviewed head SHA. Otherwise the PR goes back to Cody.

## Merge gate

Green required checks plus an approval on the current head from a reviewer identity distinct from the author,
carrying the verdict record. A clean rebase keeps the approval; a code-changing conflict needs a fresh review.
