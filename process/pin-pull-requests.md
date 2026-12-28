<!-- rule-owner: agent -->
<!-- rule-for: flow, rev -->
# Pin pull requests

A **pin pull request** lives in a product's deploy repo and moves the deploy pin to a commit that already
passed the quality gate on the source repo. Routine pin updates merge on Rev's pin check alone. They do
not spend a jury round.

This file is the source of truth for pin routing, the pin check, and the merge that follows a pin-check
approval. Story pull requests keep the jury path in [quality-dial.md](quality-dial.md). Design notes:
[docs/pin-check.md](../docs/pin-check.md). Reference implementation: `portal/src/review/pin.ts`.

## Settings

These are product (or instance) settings. They name no adopter repo. When `deploy.repo` or
`deploy.pin_path` is unset, pin routing is off and every pull request takes the jury path.

| Key | Meaning |
|---|---|
| `deploy.repo` | The deploy repo (`owner/name`). A pin check runs only for a pull request in this repo. |
| `deploy.pin_path` | Path of the pin file inside the deploy repo. |
| source repo | The product's claimed repo. The pinned commit must already be on this repo's default branch. |
| source default branch | The branch whose green required checks make a commit eligible to pin. |

The pin file's only meaningful content is a 40-character commit SHA (plain SHA, or one `sha` / `commit` /
`pin` / `ref` assignment). Comments and blank lines are ignored. Anything else is unreadable.

## What counts as pin-only

A pull request is **pin-only** when every changed path is `deploy.pin_path` and the pin file at the head
names a 40-character SHA. Any other changed file, a rename of the pin file, or an unreadable pin is an
extra change.

The check reads the pin from the file at the pull request head. It never trusts the pull request title,
body, or comments for the SHA.

## Rev's pin check

Rev runs the pin check with no jurors and no model call.

The check **approves** the exact head only when all of these hold:

1. The pull request is in `deploy.repo`.
2. The diff is pin-only.
3. The pinned commit is on the source repo's default branch.
4. That commit's required checks are green.

On a pass Rev records a pin-check marker (below) and approves the head SHA. On any other result Rev
answers `full-review`, starts no jurors, posts no approval, and changes nothing else. A pin-only diff
whose commit is missing from the default branch, or whose required checks are red, also answers
`full-review`.

```html
<!-- fleet-pin-check {"v":1,"pr":12,"head_sha":"<40 hex>","repo":"<deploy repo>",
  "pin_path":"<path>","pinned_sha":"<40 hex>","outcome":"approve"} -->
```

The marker holds no secret and no pull request text. Flo accepts it only from the Rev identity.

## Flo routing

When a pull request opens or its head changes:

1. If the pull request is in the product's deploy repo, Flo sends it to Rev's pin check first.
2. A pin-check `approve` is the review approval for that head. Flo starts no jury.
3. A pin-check `full-review` answer, or any pull request outside the deploy repo, goes to the full jury
   round ([quality-dial.md](quality-dial.md)).
4. A pin pull request that also changes an unrelated file is not pin-only, so it takes the full jury
   round.

## Merge

Flo merges a pin-check approval only when all of these hold:

- the pull request is in `deploy.repo`;
- Rev's pin-check marker has `outcome: approve` and `head_sha` equal to the current head;
- the approval is from the Rev identity, distinct from the author;
- required checks on that head are green.

A pin-check approval never merges a pull request outside a deploy repo. A mixed pin pull request merges
only after the full jury round, on the same merge-gate rules as any other pull request. Nobody merges an
unreviewed head. A clean rebase keeps the approval; a conflict resolution that changes code needs a fresh
check.
