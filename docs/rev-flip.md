# The Rev flip: jurors review the diff, Rev synthesizes

## Today (agentic-sdlc sdlc-reviewer 1.9.0)

Rev reviews the PR and produces findings. If there are none, Rev approves with no jury. Otherwise three jurors on
three different models vote keep/drop on **Rev's** findings (blocker/bug kept at 2 of 3, nit at 3 of 3; kept nits
are notes only). Jurors cannot add findings, so anything Rev misses is never seen.

## Target

1. **Three independent juror reviews.** Each juror (different model, cross-vendor where available) reviews the full
   diff against the story and rubric and returns its own findings. Jurors never see each other or Rev's opinion.
2. **Rev synthesizes.** Rev clusters duplicate findings across jurors (same file, nearby line, same problem),
   decides each cluster by agreement, and writes one verdict and round report.
3. **Decision.** A blocker/bug cluster is kept when raised by 2 or more jurors (or raised by 1 and confirmed in an
   optional confirm pass; open question). Nits are notes only. Clean plus green CI means Rev approves the reviewed head.

## What survives from sdlc_reviewer

| Piece | Fate |
|---|---|
| `review()` | Becomes `juror-review`: same prompt build, diff loading and fail-closed checks, run 3x on 3 models |
| `diff_of`, `fence`, size limit / `needs-split` | As-is |
| `ask_findings`, `parse_findings`, tolerant JSON parsing, re-ask, model fallback (cross-vendor first) | As-is, per juror |
| `juror_task`, `juror_contract`, `parse_votes`, `_prose_votes` | Replaced: jurors return findings, not votes |
| `THRESHOLDS` | Re-interpreted: count of jurors raising a cluster. blocker/bug 2; nit note-only |
| `tally()` | Rewritten as `cluster()` + `decide()`; abstention logic becomes "juror review missing" |
| `kept_nits`, `blocking_kept`, `outcome_of`, send-back limit 3 | As-is |
| `conclude()` | Mostly as-is: head re-check, required checks, APPROVE pinned to SHA, labels, send-back/close |
| No-jury path (`NO_JURY_LINE`) | Changes: see fast path below |
| `render()` round report | Adapt: rows become clusters with "raised by juror-n (model)" |
| Event-driven rounds (`sdlc-jury` marker, `helper-ended`, resume) | As-is; the marker records reviews instead of votes |
| `check-juror-tally.mjs` (agent-factory) | Update parser to a new verdict marker (prefer a machine-readable marker over regex on markdown) |
| `sdlc-merge` `tallied()` | Update to the same marker; other gate checks unchanged |

## Fast path (replaces "zero findings, no jury")

Option A: one juror reviews first; if it finds nothing and the dial is `standard`, approve (cheap, weaker).
Option B: run all three always; clean only if all three return no blocker/bug (strong, 3x cost).
Option C: risk-based: docs PRs skip; small PRs use A; `strict` dial and large diffs use B. Recommended.

## Open questions

1. **Thresholds when jurors originate findings.** Is "2 of 3 raised it" too strict, since independent reviewers
   rarely flag the identical issue? Options: 2-of-3 raise; 1 raise plus a confirm vote by the other two; or any
   blocker raised by one juror is kept.
2. **Clustering.** Deterministic (file + line window + severity) or a model-assisted dedupe by Rev? A model dedupe is a
   new place to get it wrong; it must be auditable in the report.
3. **Severity disagreement.** Two jurors raise the same issue as bug and nit: which severity wins?
4. **Cost.** Three full reviews per PR is about 3x today's review spend (today's jury reads Rev's findings plus a
   shortened diff). Needs a per-round budget and the fast path.
5. **Prompt budget.** Today's juror prompt is capped near 20,000 characters, with the diff shortened. A full
   review needs the whole diff (up to the 60 KB limit), so the harness helper limit must rise or jurors run as full agents.
6. **Self-approval.** GitHub ignores an approval from the PR author. Rev's approving identity must differ from Cody's
   (separate apps), and juror runs must not approve. Check `isAuthorizedReviewer` still holds for the new marker.
7. **Missing juror.** If one juror review fails after fallback, is a 2-review verdict allowed under `standard`?
8. **Rev's own review.** Does Rev also review (a 4th voice) or only synthesize? Recommendation: only synthesize, to
   keep it independent of the jurors.
