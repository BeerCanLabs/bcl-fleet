---
# Machine-readable header; schema: epic.schema.json.
kind: epic
template: epic-v1
version: 1
number: 0                    # <epic issue number>
product: "<product-id>"
title: "<short title>"
outcome: "<what changes for users when every story is done>"
success_measure: "<how we know it worked; observable>"
scope:
  in: ["<item>"]
  out: ["<item>"]
stories: []                 # issue refs, each meeting the story DoR on its own; same list as the epic map
epic_map: "docs/epic-maps/epic-<number>.json"   # the map the team approved in the portal; .yaml for an older one (epic-map.md)
# draft_architecture_check: "<DRAFT check and gaps; required only when the DRAFT add-on is on>"
lenses:
  product: "<why this epic, why now>"
signatures: []
---

# Epic: <title>

**Outcome:** <...>
**Success measure:** <...>

## Epic map

The map is the data file named in `epic_map`; the SVG and table beside it are generated. The product team approves it
before any story of this epic is Ready ([epic-map.md](../epic-map.md)). Template: [epic-map.yaml](epic-map.yaml).

## Stories
- #<n> <title>

## Status

**Done:** <what is finished, in plain words>
**Next:** <what the next session should do>
**Branch:** <branch name, or none>

## Out of scope
- <item>

## Signatures (epic version <n>)
| Role | Lenses | Signer | Signed |
|---|---|---|---|
| Product owner | product | | |
