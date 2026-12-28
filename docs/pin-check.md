# Pin check: pin-only deploy pull requests skip the jury

Status: **spec, ready to build**. The process-level rules live in `process/pin-pull-requests.md`. This file is the
design. Story pull requests keep the jury path in `docs/rev-flip.md`.

## Why

A pin pull request only moves the deploy pin to a commit that already passed the quality gate. Spending a jury
round on that change adds cost and delay without reviewing new product code. Any extra file in the same pull
request is product work and takes the full round.

## Check

Rev loads the pull request files and the pin file at the head. The pinned SHA comes from that file, never from
the pull request text. The check is deterministic and starts no jurors.

Pass, all required:

1. Pull request repo equals `deploy.repo`.
2. Every changed path is `deploy.pin_path`.
3. The pin file names one 40-character commit SHA.
4. That commit is on the source repo's default branch.
5. That commit's required checks are green.

On a pass Rev approves the exact head and records:

```html
<!-- fleet-pin-check {"v":1,"pr":12,"head_sha":"<40 hex>","repo":"<deploy repo>",
  "pin_path":"<path>","pinned_sha":"<40 hex>","outcome":"approve"} -->
```

The record is the comment's only fleet record and stands alone on its last line (`docs/rev-flip.md` section 4).

On any miss Rev answers `full-review` and changes nothing. Flo then starts the full jury round.

## Flo and merge

Flo sends every deploy-repo pull request to the pin check first. A pin-check approval is enough for Flo to
merge when required checks on the pull request head are green. A pin-check approval never merges a pull request
outside the deploy repo.

Reference implementation: `portal/src/review/pin.ts`, with the GitHub reads in `portal/src/review/merge-gate.ts`. Rev
calls it as `review_pin_check` (`skills/review/pin_check.py`). The settings come from `sdlc.yaml` on the deploy repo's
default branch:

```yaml
deploy:
  repo: acme/widget-deploy
  pin_path: deploy/pin
  source_repo: acme/widget
  source_branch: main   # optional; the source repo's default branch when left out
```

Tests: `portal/test/pin.test.ts`, `skills/review/tests/test_gates.py` and `skills/review/test/python-parity.test.ts`.
