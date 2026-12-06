# Product configuration

Product portal records configuration for each registered product. These are **runtime variables**: the product can override code defaults through the portal UI without a code change or redeploy. The harness reads these at agent startup and passes them to skills.

## Schema

```yaml
productId: string                 # Issued by portal on registration
name: string                      # Product name
pm: { name: string, login: string }
techLead: { name: string, login: string }
team: string                      # Team identifier or names
repos: [{ owner: string, name: string }]  # Repos this product claims (v1: exactly one)

# Quality dial and jury thresholds (runtime config variables)
qualityDial: { enum: [docs, standard, strict] }  # Default: standard
juryCount: { type: integer, minimum: 1, maximum: 3, default: 3 }
juryModelTier: { enum: [base, standard, premium], default: standard }
retryLoopCount: { type: integer, minimum: 1, maximum: 5, default: 3 }

# Sprint parameters (runtime config)
sprintDuration: { type: integer, minimum: 1, maximum: 8, default: 4, unit: hours }
sprintBudget: { type: number, minimum: 0, unit: USD, default: null }  # null = unlimited

# Definition of Ready signers (by role)
dorSigners: [
  { role: "po", name: string, login: string },
  { role: "tech-lead", name: string, login: string },
  # ... more signers per product's DoR template
]

# Optional agents enabled (MLP: Flow, Cody, Rev required; Archie optional)
enabledAgents: [string]           # ["flow", "cody", "rev", "archie"]

# DoR template selection (v1: story, epic, sprint)
dorTemplate: { enum: [story, epic, sprint], default: story }
```

## Mutation rules

- PM and tech lead may edit any field except `productId`.
- Portal validates DoR signers match the template's required roles.
- Jury thresholds may not be edited mid-sprint; they lock when a sprint starts (see `process/sprints.md`).
- No field shall contain a secret (checked at write time; see `process/secrets-rule.md`).

## Defaults in code

Skills and agents use these built-in defaults if the portal record is missing or incomplete:

```yaml
qualityDial: standard
juryCount: 3
juryModelTier: standard
retryLoopCount: 3
sprintDuration: 4
sprintBudget: null
```

An adopter harness may override defaults at startup; instance repos record their overrides (not in this repo).
