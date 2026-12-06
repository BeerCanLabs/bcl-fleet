# Harness config contract

When an agent instance starts or the product record changes, the harness must inject product configuration into the agent's context. Skills read this config to override hard-coded defaults.

## Context shape

The harness provides config to the agent in a standard shape (the medium is harness-specific: environment variables, agent state dict, API context, etc.):

```json
{
  "productId": "string (from portal)",
  "qualityDial": "docs | standard | strict",
  "juryCount": "integer 1-3",
  "juryModelTier": "base | standard | premium",
  "retryLoopCount": "integer 1-5",
  "juryThresholdBlocker": "integer 1-3",
  "juryThresholdBug": "integer 1-3",
  "juryThresholdNit": "integer 0-3 (0 = note-only)",
  "sprintDuration": "integer hours",
  "sprintBudget": "float USD or null",
  "definitionOfReadySigners": [
    { "role": "po", "login": "string" },
    { "role": "tech-lead", "login": "string" }
  ]
}
```

## Sources

1. **Portal product record** (primary): config stored when the product is registered or edited.
2. **Harness defaults** (fallback): instance-specific overrides for config not in the portal (harness-specific).
3. **Skill code defaults** (fallback): hard-coded defaults if config is missing at both levels.

## Skill contract

Every skill that depends on config must:
1. Try to read config from agent context (harness-specific: `process.env.CONFIG_VAR`, agent state, etc.).
2. Fall back to a hard-coded default if not found.
3. Never fail if config is missing; always have a sensible default.
4. Log the config values used in its first action (for audit: "Run with juryCount=3, retryLoopCount=3, juryThresholdBlocker=2").

## Update frequency

- Config is read at agent startup and cached for the agent's lifetime.
- If the product record changes mid-sprint, the harness may (but need not) restart the agent to pick up the new config.
- Jury thresholds lock when a sprint starts (see `process/sprints.md`) and must not change mid-sprint.

## Validation

- Config values must be valid (types, ranges, enums as declared in `process/product-config.md`).
- Thresholds must be internally consistent (blocker threshold >= bug threshold >= nit threshold, typically).
- If config is invalid, the harness must fail the agent startup or return a validation error; the agent must not proceed with invalid config.
