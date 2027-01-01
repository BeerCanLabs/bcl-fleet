<!-- rule-owner: agent -->
<!-- rule-for: flow -->
# Tunables (per-product configuration)
<!-- rule-for: flow, cody, rev, archie, tessa, thanos -->

Every setting below lives in the Product Portal as per-product configuration. The **default** column is what code
ships; a product overrides any of them. Schema and defaults in code: `portal/src/config/schema.ts` (which must match
this table; this table wins). Hard rule: [hard-rules.md](hard-rules.md#1-no-hard-coded-tunables).

## Quality dial (Rev gate)
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie, cody, rev -->

| Key | Type / range | Default | Meaning |
|---|---|---|---|
| `review.dial` | `standard` \| `strict` | `standard` | Base review level. The DoR security lens forces `strict` for that story's PR. There is no `docs` value: docs-only PRs use the same review plan. |
| `review.juror_count` | int 0-5 | `3` | `0` = Rev reviews alone. `1+` = that many jurors review the diff, Rev merges, and that many new jurors vote. |
| `review.juror_model_tier` | `economy` \| `standard` \| `premium` | `economy` | Model tier for jurors (lower tier by design; diversity comes from count and vendors). |
| `review.rev_model_tier` | `economy` \| `standard` \| `premium` | `premium` | Model tier for Rev's merge (and Rev's own review when `juror_count` is 0). |
| `review.require_distinct_juror_models` | bool | `true` | Jurors run on different models (cross-vendor where available). |
| `review.max_retry_loops` | int 1-10 | `5` | Failed attempts of any kind that stop a story: review send-backs, QA failures and juror errors, counted together ([review-loop.md](review-loop.md#when-a-story-stops)). |
| `review.keep_threshold.blocker` | int 1-5 | `1` | Pass 2 jurors who must vote keep on a blocker for it to be kept (clamped to the votes received). |
| `review.keep_threshold.bug` | int 1-5 | `2` | Pass 2 jurors who must vote keep on a bug for it to be kept (clamped to the votes received). |
| `review.diff_split_limit_bytes` | int | `60000` | Above this, Rev returns `needs-split` instead of reviewing. |
| `review.juror_timeout_seconds` | int | `300` | A juror that has not answered by then is replaced. The start of its run counts. |
| `review.min_juror_reviews` | int 0-`juror_count` | `juror_count` | A failed juror review never shrinks the panel: the round needs a full panel of usable reviews, or it fails closed. |
| `review.round_budget_usd` | number \| unset | unset | Spend cap per review round of one story: Rev's and the jurors' runs. A round that reaches it is finished, then that story stops until the product owner raises the cap. Other stories go on. Small work has no round budget. |

Nits have no threshold: they are always notes and never block (hard rule 3).

## Phases
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie -->

A phase is one dependency layer of an approved epic map: the longest chain of dependent slices, not a time box (see [phases.md](phases.md) and [phase-breakdown.md](phase-breakdown.md)). An optional time box and the budget are read from these keys only; they are never hard-coded in process or code. `phase.duration_hours` has no preset. A time box exists only when the product owner sets one for that phase at phase start, and Flo records it on the phase issue. A stored block under the keys' earlier name is rejected with a pointer to `phase.*`.


| Key | Type / range | Default | Meaning |
|---|---|---|---|
| `phase.duration_hours` | number 1-40 or unset | unset | Optional time box for one phase. Unset unless the product owner sets it for that phase at phase start; recorded on the phase issue. When unset, planning does not fit, trim, or split work to a clock. When set, it sizes what planning accepts for that phase. |
| `phase.budget_usd` | number \| unset | unset | Hard spend cap for the phase: at 100% no new story starts, and each story in progress stops after its current review round ([phases.md](phases.md#budget-caps-spend)). Counted from the run costs Flo records. |
| `phase.budget_warn_pct` | int 1-100 | `80` | Flo warns the PO at this share of the budget. |
| `stories.max_parallel` | int 1-20 | `2` | How many stories of the product may be in progress at once ([workflow.md](workflow.md), step 7). `1` works through them one at a time. |
| `stories.check_after_minutes` | int 5-1440 | `60` | A story in progress is given to Flo to check this long after it started or was last checked, so a run of Cody that was lost does not hold its place. |

## Definition of Ready and Done
<!-- rule-for: flow, archie -->

| Key | Type | Default | Meaning |
|---|---|---|---|
| `dor.template` | string | `story-v1` | Which story template the product uses. |
| `dor.signers` | list of `{role, lenses[], min}` | PO: product, design; tech lead: architecture, security, testability | Who signs which lens. Every lens must be covered. Not asked for a story of an [approved intent map](definition-of-ready.md#stories-of-an-approved-intent-map). |
| `dor.allow_same_person_multiple_roles` | bool | `false` | One person may sign as two roles. |

## Tests of a repo
<!-- rule-for: flow, cody -->

Read from `sdlc.yaml` on the repo's default branch, not from the portal, because it belongs to the code.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `test_command` | one command on one line | unset | The repo's full test command, for example `npm test`. Cody's self-check runs it ([self-check.md](self-check.md)). Product setup writes it when the repo's files show one clear way to run its tests; otherwise add it when the repo has tests. Unset: Cody names the command, and the pull request says so. |

## Fleet roles

| Key | Type | Default | Meaning |
|---|---|---|---|
| `fleet.uxDesigner` | bool, agent id, or unset | unset | Optional UX Designer. Off when unset. When set, Flo brings the UX Designer into grooming for a story that adds a new screen ([ux-grooming.md](ux-grooming.md)). |
## Approvals
<!-- rule-for: flow, archie -->

Who may approve a grooming item is a per-product rule. The checker is in [approval.md](approval.md).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `approval_rule.roles` | list of role names | `product_owner` | Roles whose approval of a grooming item counts. A team member whose role is not listed does not count. |

## Deploy
<!-- rule-owner: dale -->
<!-- rule-for: flow, tessa, thanos -->

The Definition of Done asks whether the product has a deploy environment, not whether it skips a step. v1 assumes
DevSpace as that environment. Promotion from a lower environment to an upper environment is out of v1.
`deploy.environment` is the product's first runtime environment; promotion beyond it, and any human gate in
CD, belongs to the adopting company's CD pipeline
([workflow.md](workflow.md#principle-the-fleet-checks-intent-it-does-not-gate-runtime-environments)).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `deploy.enabled` | bool | `true` | The product deploys. If `true`, Done includes deploy to `deploy.environment` plus a passing smoke check. If `false`, Done ends at merged with green CI and the remaining DoD items, and Thanos creates, deploys and sets up nothing for the product, even with an environment recorded. If `true`, he does so only when a fleet admin has turned on "Let Thanos create and deploy". |
| `deploy.environment` | lowercase slug | `devspace` | The product's (single) deploy environment. Required and must match `^[a-z][a-z0-9-]{0,62}$` when `deploy.enabled` is true; ignored for Done when disabled, but still stored as a slug. |

## QA load checks
<!-- rule-owner: agent -->
<!-- rule-for: tessa -->

Tessa's smoke, load and performance checks read these defaults. A story may state tighter p95 or error-rate
thresholds; the hard caps still apply. `qa.load.allowed_hosts` is empty until the product names its preview
hosts. An empty list refuses every target.

| Key | Type / range | Default | Meaning |
|---|---|---|---|
| `qa.load.smoke_vus` | int 1-`max_vus` | `1` | Virtual users for smoke. |
| `qa.load.smoke_duration_seconds` | number | `2` | Smoke window. Smoke also stops after a short fixed request count. |
| `qa.load.load_vus` | int 1-`max_vus` | `5` | Virtual users for load. |
| `qa.load.load_duration_seconds` | number | `5` | Load window. |
| `qa.load.performance_vus` | int 1-`max_vus` | `8` | Virtual users for the performance threshold check. |
| `qa.load.performance_duration_seconds` | number | `8` | Performance window. |
| `qa.load.max_vus` | int 1-100 | `20` | Hard cap on virtual users. A request above the cap is lowered. |
| `qa.load.max_duration_seconds` | number 1-120 | `30` | Hard cap on run duration. |
| `qa.load.max_rps` | int 1-500 | `50` | Hard cap on requests per second. |
| `qa.load.p95_ms` | number | `500` | Default p95 latency threshold in milliseconds. |
| `qa.load.error_rate` | number 0-1 | `0.01` | Default HTTP error-rate threshold. |
| `qa.load.allowed_hosts` | list of host names | `[]` | Preview and non-prod hosts the checks may call. Production hosts are refused. |

## QA (Tessa)
<!-- rule-owner: agent -->
<!-- rule-for: flow, tessa -->

These keys stay **unset** (`null`) until a person decides them. See [qa-contract.md](qa-contract.md). Code ships no
default that pretends the decision is already made.

| Key | Type / range | Default | Meaning |
|---|---|---|---|
| `qa.relative_to_review` | `before-review` \| `after-review` \| `parallel` \| unset | unset | Where Tessa's QA run sits relative to Rev. Open. |
| `qa.model_tier` | `economy` \| `standard` \| `premium` \| unset | unset | Model tier for Tessa. Open. The instance picks the model id after a tier is chosen. |
## QA browser checks
<!-- rule-for: tessa -->

| Key | Type / range | Default | Meaning |
|---|---|---|---|
| `qa.browser.check_timeout_seconds` | int 1-300 | `30` | Longest a single UI criterion may run before it fails. |
| `qa.browser.run_timeout_seconds` | int 1-1800 | `180` | Longest a whole browser run may take. Remaining UI criteria fail with a timeout. |
## Fleet setup: DRAFT add-on
<!-- rule-for: archie -->

DRAFT is fleet-level, not per-product, and required: setup always turns it on. Setup writes `fleet.yaml`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `draft.enabled` | bool | `true` | DRAFT add-on. The Epic Definition of Ready and working agreement include the DRAFT architecture check. A `fleet.yaml` with `false` fails validation and the DoR DRAFT gate. |
| `draft.adoption` | `already-adopted` \| `want-to-adopt` | `want-to-adopt` | `want-to-adopt`: the proposed drafting table was accepted and DRAFT is set up there. `already-adopted`: the admin named a repo DRAFT is already installed in. Setup checks the configuration before pulling anything in. A file with `none`, `no-draft` or no adoption fails validation. |
| `draft.drafting_table` | `org/name` | `<org>/<company-slug>-drafting-table` | The company's drafting table repository. |
| `draft.install_dir` | path \| null | `null` | Local DRAFT installation pulled in for `want-to-adopt`. |

## Access and repos
<!-- rule-owner: dale -->

| Key | Type | Default | Meaning |
|---|---|---|---|
| `repos.max_per_product` | int 1-50 | `10` | How many repos a product may have. The first is its main repo. |
| `agents.optional` | list | `[]` | Kept for older product configs. It no longer turns agents on or off: Archie and Tessa are fleet agents and are always included. |
| `fleet.uxDesigner` | object \| unset | unset | Optional UX Designer role. Unset or `null` means the role is off. An object turns it on. |
| `fleet.uxDesigner.name` | string | `UX Designer` | Display name when the role is on. |
| `fleet.uxDesigner.model` | string \| unset | unset | Model the UX Designer runs on. The instance picks; this product does not invent a choice. |
| `fleet.uxDesigner.verdict` | `required` \| `advisory` \| unset | unset | Whether a UX verdict is required or advisory. Still undecided; leave unset until the product owner chooses. |
| `recovery.products_per_run` | int 1-20 | `1` | Products one recovery wake may touch after an un-pause. |
| `recovery.prs_per_repo` | int 1-100 | `20` | Open pull requests one recovery wake may list in one repo. |

## Name mapping to draft PR #2
<!-- rule-for: none -->

Draft PR #2 (`process/runtime-config.md`) uses camelCase names with partly different meanings. Until one naming is
chosen, this is the mapping:

| This file | PR #2 | Difference |
|---|---|---|
| `review.dial` | `qualityDial` | same |
| `review.juror_count` | `juryCount` (1-3) | here 0 is allowed (Rev alone) and up to 5 |
| `review.juror_model_tier` | `juryModelTier` (`base`/`standard`/`premium`) | tier names |
| `review.max_retry_loops` | none | PR #2's `retryLoopCount` is malformed-reply re-asks, not send-backs |
| (implementation detail) | `retryLoopCount` | re-asks stay a code constant-with-default, `review.model_reask_limit` (default 2) if exposed |
| `review.keep_threshold.blocker` / `.bug` | `juryThresholdBlocker` / `juryThresholdBug` | default for blocker here is 1 (see rev-flip.md Q1) |
| nits never block | `juryThresholdNit` = 0 | here not configurable at all |
| `phase.duration_hours`, `phase.budget_usd` | `sprintDuration`, `sprintBudget` | renamed here; PR #2 keeps the old names |
| `dor.signers` | `definitionOfReadySigners` | same idea, lens-based here |
