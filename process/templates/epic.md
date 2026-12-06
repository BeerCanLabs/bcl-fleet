---
# Machine-readable header; schema: epic.schema.json.
kind: epic
template: epic-v1
version: 1
product: "<product-id>"
title: "<short title>"
outcome: "<what changes for users when every story is done>"
success_measure: "<how we know it worked; observable>"
scope:
  in: ["<item>"]
  out: ["<item>"]
stories: []                 # issue refs, each meeting the story DoR on its own
lenses:
  product: "<why this epic, why now>"
signatures: []
---

# Epic: <title>

**Outcome:** <...>
**Success measure:** <...>

## Stories
- #<n> <title>

## Out of scope
- <item>

## Signatures (epic version <n>)
| Role | Lenses | Signer | Signed |
|---|---|---|---|
| Product owner | product | | |
