# Runtime configuration

The fleet reads configuration at agent startup from the product record (via portal API) and from the harness environment. The **process layer is source of truth**: if code and prose differ, prose wins and code is a bug.

## Config hierarchy (highest to lowest priority)

1. **Portal product record:** product-specific runtime variables (`process/product-config.md`).
2. **Harness environment:** instance-level defaults and overrides (in the adopter's instance repo, not here).
3. **Skill code defaults:** hard-coded fallbacks in the skill implementation.

## Quality dial variables

These control the Rev quality gate (see `process/quality-dial.md` and `docs/rev-flip.md`):

| Variable | Type | Scope | Default | Meaning |
|---|---|---|---|---|
| `qualityDial` | enum | per product | `standard` | PR review level: `docs` / `standard` / `strict` |
| `juryCount` | int 1-3 | per product | `3` | Number of independent jurors; 1 = fast path, 3 = full review |
| `juryModelTier` | enum | per product | `standard` | Juror model tier: `base` (fast) / `standard` / `premium` (most capable) |
| `retryLoopCount` | int 1-5 | per product | `3` | Max re-ask rounds if a juror model reply is malformed |
| `juryThresholdBlocker` | int 1-3 | per product | `2` | Juror count to keep a blocker finding (see decision rules) |
| `juryThresholdBug` | int 1-3 | per product | `2` | Juror count to keep a bug finding |
| `juryThresholdNit` | int 1-3 | per product | `0` (note-only) | Jurors to keep a nit; 0 = never blocks |

## Sprint parameters

| Variable | Type | Scope | Default | Meaning |
|---|---|---|---|---|
| `sprintDuration` | int hours | per product | `4` | Sprint block length |
| `sprintBudget` | float USD | per product | `null` (unlimited) | Per-sprint spend cap (gate: Finley) |
| `definitionOfReadySigners` | list | per product | Per template | Required signers and roles for DoR |

## Harness contract

When an agent starts or the product record changes, the harness injects config into the agent context:

```json
{
  "productId": "string",
  "qualityDial": "string",
  "juryCount": 3,
  "juryModelTier": "standard",
  "retryLoopCount": 3,
  "juryThresholdBlocker": 2,
  "juryThresholdBug": 2,
  "juryThresholdNit": 0,
  "sprintDuration": 4,
  "sprintBudget": null
}
```

Skills read config from agent context (the how is harness-specific: environment variables, agent state, API call, etc.). **Never hardcode thresholds in a skill.**

## Decision thresholds (from tally/skill.yaml)

Keep a cluster when:
- `blocker`: raised by >= `juryThresholdBlocker` jurors (default 2 of 3)
- `bug`: raised by >= `juryThresholdBug` jurors (default 2 of 3)
- `nit`: raised by >= `juryThresholdNit` jurors (default 0, so nits are always notes-only)

See `skills/tally/skill.yaml` rules section and `process/quality-dial.md`.

## Implementation checklist

- [ ] Product portal API stores and returns product config (see `MLP.md` Portal contract).
- [ ] Harness injects config into agent context at startup.
- [ ] `tally` skill reads thresholds from config, not hard-coded.
- [ ] `review` skill reads `retryLoopCount` and `juryModelTier` from config.
- [ ] Flow skill reads `sprintDuration` from config.
- [ ] All config keys that could affect audit or audit differ across products are logged in the round report.
