# The Rev flip: jurors review the diff, Rev synthesizes

Status: **spec, ready to build**. The process-level summary lives in `process/quality-dial.md`; the tunables in
`process/tunables.md`. This file is the detailed design. Where it says "recommended" the choice is made but Dale can
overrule it (listed again at the end).

## 1. Today (agentic-sdlc sdlc-reviewer 1.9.0)

Rev reviews the PR and produces findings. If there are none, Rev approves with no jury ("no-jury path"). Otherwise
three jurors on three different models vote keep/drop on **Rev's** findings (`THRESHOLDS = {blocker: 2, bug: 2,
nit: 3}`); kept nits are notes only. Diffs over `MAX_DIFF_BYTES = 60_000` get `needs-split`. After
`SEND_BACK_LIMIT = 3` send-backs the PR is closed for a rethink. Juror prompts are capped at `JUROR_PROMPT_BUDGET =
19_000` characters with a shortened diff. Rev never uses REQUEST_CHANGES.

Weakness: jurors cannot add findings, so anything Rev misses is never seen, and every number above is a code constant.

## 2. Target in one paragraph

`juror_count` jurors (default 3, lower-tier models, different vendors where available) each review the **full PR
diff** against the story and the severity rubric, independently and without seeing each other or Rev. Rev (higher
tier) **synthesizes**: clusters duplicates, applies the keep thresholds by severity, verifies each kept blocker
against the diff, and writes one verdict. Kept blockers and bugs go back to Cody; nits are posted as notes and never
go back. With `juror_count: 0`, Rev reviews alone. Every number comes from the product's resolved configuration.

## 3. Quality dial: runtime variables

All read from the resolved product configuration (portal overrides on code defaults). Defaults:

```yaml
review:
  dial: standard                 # standard | strict
  juror_count: 3                 # 0 = Rev alone; 1..5 = jurors + Rev synthesis
  juror_model_tier: economy      # economy | standard | premium
  rev_model_tier: premium
  require_distinct_juror_models: true
  max_retry_loops: 3             # send-backs before close-for-rethink
  keep_threshold:
    blocker: 1                   # jurors raising it; Rev must verify a blocker kept on 1 raise
    bug: 2
  diff_split_limit_bytes: 60000
  juror_timeout_seconds: 600
  min_juror_reviews: null        # null = juror_count - 1 (standard), juror_count (strict)
  round_budget_usd: null
```

Rules on the variables:

- **Nits have no threshold.** They can never block (hard rule). The schema rejects `keep_threshold.nit`.
- Thresholds are **clamped** to the juror reviews actually received: `effective = max(1, min(threshold, received))`.
- `dial: strict` (set by the story's security lens or the product) forces `min_juror_reviews = juror_count`.
- There is no docs-only exception: every PR that enters the gate uses `review.juror_count` (`0` = Rev alone).
- Model **tiers** are abstract; the instance maps a tier to concrete models and vendors. The process never names a model.

Reference implementation of schema, defaults and clamp: `portal/src/config/schema.ts`.

## 4. The round, step by step

1. **Trigger.** PR opened or updated (event), CI started. Rev loads the resolved config and records its version.
2. **Size gate.** Formatted diff over `diff_split_limit_bytes` (UTF-8 bytes, headers included): post `needs-split`,
   no review, no send-back count. Diff size does not change the juror count; a 5-line PR and a 5,000-line PR under
   the byte limit take the same path. The reference planner is `portal/src/config/review-plan.ts`.
3. **Juror reviews.** Each juror gets the same input: story header (goal, acceptance criteria, lenses), the severity
   rubric, the full diff, and the PR body. It returns findings `{id, severity, file, line, finding, suggested_fix}`
   (schema: `skills/review/skill.yaml`). Severity is `blocker`, `bug`, `nit`, or `owner-decision`. Jurors run in
   parallel, read-only, with a token that cannot approve.
4. **Cluster** (deterministic first): same file, line within +/-5, after normalizing whitespace. Rev may then merge
   clusters it judges to be the same problem, and every merge is written into the report with a one-line reason.
   Rev may not delete a juror finding; it can only merge it or mark it not-kept with a reason.
5. **Severity.** A cluster's support at severity S is the number of distinct jurors who raised it at S **or higher**.
   It is kept at the highest severity whose support meets the effective threshold. Example: bug + nit from two jurors
   = bug support 1 (not kept under threshold 2), shown as a note.
6. **Blocker verification.** A blocker kept on fewer than 2 raises must be confirmed by Rev against the diff. Rev
   either confirms (kept), or downgrades with a written reason (shown in the report, and the PR author may ask Flow
   for a re-review).
7. **Verdict.**
   - No kept blocker or bug, CI green on the reviewed head: Rev **approves** pinned to the head SHA.
   - Kept blocker or bug: Rev posts the findings as a comment (never REQUEST_CHANGES), Flow sends the PR back to Cody,
     send-back count + 1. At `max_retry_loops` Cody closes the PR and writes a rethink note.
   - `owner-decision`, and a finding that contradicts the previous round on the same file and rule: never send back.
     Cody writes the safe placeholder, the question is listed on the PR, and Flow adds it to the digest
     (process/review-loop.md).
   - Nits: posted in the report as notes. They never send back, never withhold approval, never count.
   - Not enough juror reviews (see failures): verdict `incomplete`, no approval and no send-back.
8. **Head check.** If the head moved during the round, the verdict is discarded and a new round starts.

`juror_count: 0`: Rev reviews alone at `rev_model_tier` (steps 3-6 collapse into Rev's own findings; thresholds do
not apply; every blocker or bug Rev raises is kept).

## 5. Output: the verdict record

The round report is Markdown for people plus one machine-readable marker the merge gate parses (replacing the regex
parse in `check-juror-tally.mjs` and `sdlc-merge tallied()`):

```html
<!-- fleet-verdict {"v":1,"pr":12,"head_sha":"<40 hex>","round":2,"config_version":7,
  "outcome":"approve|send_back|incomplete|needs_split|close_rethink",
  "open_questions":0,
  "jurors":[{"id":"juror-1","tier":"economy","model":"<instance model id>","status":"ok|timeout|invalid"}],
  "kept":[{"cluster":"c1","severity":"bug","support":2,"raised_by":["juror-1","juror-3"]}],
  "notes":3,"send_backs":1} -->
```

The marker holds no secret and no model output text. The merge gate requires `outcome: approve` with `head_sha` equal
to the PR head, posted by the Rev identity.

## 6. Failure modes

| Failure | Behavior |
|---|---|
| Juror timeout (`juror_timeout_seconds`) | Retry once on the next model in the instance's fallback list (cross-vendor first). Still missing: counted missing. |
| Juror reply invalid | Bounded re-asks (implementation default 2), then fallback model, then counted missing. |
| Fewer than `min_juror_reviews` reviews | Verdict `incomplete`; Flow re-runs the round once, then flags the PR for a human. No approval, no send-back. |
| All jurors fail, `dial: standard` | Same as above; Rev does **not** silently fall back to reviewing alone. |
| Portal unreachable | Use the last resolved config logged for the product; record `config_source: last-resolved`. None logged: stop with `config_unavailable`. Never silent code defaults. |
| Round over `round_budget_usd` | Finish in-flight calls, then `incomplete` with reason `budget`; Flow tells the PO. |
| Head moved mid-round | Discard, start a new round on the new head. |
| Diff could not load in full | `incomplete` with `incomplete_diff`; never review a partial diff. |
| Secret-shaped text in a finding | The finding text is redacted to its location before posting (secrets rule). |

## 7. Answers to the 8 open questions (recommended; Dale can overrule)

1. **Thresholds when jurors originate findings.** Blocker kept on 1 raise **with Rev verification**; bug kept on 2
   raises. Both are per-product tunables.
2. **Clustering.** Deterministic first (file, +/-5 lines), then auditable Rev merges with a written reason; Rev can
   never delete a finding.
3. **Severity disagreement.** Support counts raises at that severity or higher; the cluster is kept at the highest
   severity that meets its threshold.
4. **Cost.** Jurors default to the economy tier; optional `round_budget_usd` caps a round. Cost scales with
   `juror_count` and the model tiers: default is about 3 economy reviews plus one premium synthesis, on every PR
   that enters the gate (no size-based shortcut).
5. **Prompt budget.** The harness must give a juror the whole diff up to `diff_split_limit_bytes` plus about 10 KB of
   framing. A harness that cannot must run jurors as full agents that fetch the diff themselves. Added to the harness
   contract as a requirement.
6. **Self-approval.** Rev's approving identity differs from Cody's; jurors get read-only tokens that cannot approve;
   the merge gate accepts the marker only from the Rev identity (`isAuthorizedReviewer` keyed on identity, not text).
7. **Missing juror.** Allowed down to `min_juror_reviews` (default `juror_count - 1` under standard, all under strict).
8. **Rev's own review.** Rev only synthesizes when `juror_count >= 1`, to keep it independent; it reviews alone only
   at `juror_count: 0`. Blocker verification (step 6) is the one place Rev judges the code itself.

## 8. Migration from sdlc-reviewer 1.9.0

| 1.9.0 piece | Becomes |
|---|---|
| `review()` | `juror-review`: same prompt build, diff loading and fail-closed checks, run `juror_count` times |
| `diff_of`, `fence`, `MAX_DIFF_BYTES` / `needs-split` | As-is; limit read from `diff_split_limit_bytes` |
| `ask_findings`, `parse_findings`, re-ask, model fallback | As-is, per juror; models chosen by tier |
| `juror_task`, `juror_contract`, `parse_votes`, `_prose_votes` | Removed: jurors return findings, not votes |
| `THRESHOLDS` | Removed; `keep_threshold` from config, nits note-only |
| `tally()` | `cluster()` + `decide()` (skills/tally) |
| `SEND_BACK_LIMIT` | `max_retry_loops` from config |
| `JUROR_PROMPT_BUDGET`, `JUROR_PR_BODY_CAP` | Harness requirement (Q5); PR body cap stays an implementation default |
| No-jury path (`NO_JURY_LINE`) | Replaced by `juror_count: 0` (Rev reviews alone). There is no size-based fast path. |
| `conclude()` | Mostly as-is: head re-check, required checks, APPROVE pinned to SHA, labels, send-back/close |
| `render()` | Rows become clusters with "raised by juror-n (tier)" plus Rev's merge and downgrade reasons |
| Event-driven rounds, `sdlc-jury` marker, resume | As-is; the marker records reviews instead of votes |
| `check-juror-tally.mjs`, `sdlc-merge tallied()` | Parse the `fleet-verdict` marker |

Rollout:

1. **Shadow.** Run the new path alongside 1.9.0 on each PR, post its report as a collapsed comment, keep 1.9.0 as the
   gate. Compare kept findings for about 20 PRs.
2. **Dual marker.** The merge gate accepts either marker.
3. **Switch.** New path is the gate; 1.9.0 code removed; gate accepts only `fleet-verdict`.

Product configs start with the defaults above; no product needs to change anything to adopt the flip.

## 9. Still open for Dale

- Confirm blocker-on-1-raise with Rev verification (Q1), or prefer 2 of 3 for blockers too.
- Naming: this spec uses snake_case keys (`review.juror_count`); draft PR #2 uses camelCase (`juryCount`, 1-3, no 0).
  Pick one before the code lands; mapping in `process/tunables.md`.
