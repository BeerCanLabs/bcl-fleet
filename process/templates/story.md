---
# Machine-readable header. Flo and Cody parse this block; schema: story.schema.json.
# Replace every <...>. Keep the keys. Lens answers may be short, but none may be empty.
kind: story
template: story-v1
version: 1
ref: "#<n>"                 # this story's own issue
epic: "#<n>"                # the epic it belongs to; the epic needs an approved epic map
slice: "<slice id>"         # the slice of that map this story is assigned to
# map: "<map id>"         # with a map approved in the portal (epic-map-v3): its id there, e.g. epic-3
# demo: "<demo id>"       # and the demo on that map this story is for
layer: "<frontend | backend>"   # front end or back end; see process/frontend.md
api_contract:
  role: "<defines | consumes | none>"
  name: "<contract name, required when role is defines or consumes>"
  defined_by: "<#n of the backend story that defines the contract; required when role is consumes>"
product: "<product-id>"
repos: ["<org/repo>"]
title: "<short title>"
goal: "<As a <user>, I can <do something> so that <benefit>.>"
size_hours: "<number>"      # estimate for the owner; limits the story only when this phase has a time box
scope:
  in: ["<item>"]
  out: ["<item>"]
dependencies: []            # e.g. ["#123"] or ["#124 (stubbed)"]; a consumes story lists defined_by here (API contract first)
acceptance_criteria:
  - id: AC1
    given: "<starting state>"
    when: "<action or event>"
    then: "<observable result>"
    verify: "<unit | integration | e2e | visual | manual | doc>"   # frontend stories need visual, e2e, or manual
    evidence: "<test name or check to run; filled by Cody on the PR if unknown now>"
lenses:
  product: "<why now; smallest useful slice>"
  design: "<what the user sees; accessibility on frontend stories; or 'no user-facing change'>"
  architecture: "<modules touched, data/API changes, rollback>"
  security: "<none | auth | secrets | personal data | permissions | egress | deploy: which rule>"
  testability: "<how each AC is verified; frontend: visual or browser check, where the product is deployed or on a preview; smoke check if the product deploys>"
signatures: []              # filled by the portal / signers; agents never edit
---

# Story: <title>

**Goal:** <same as the header, in a sentence>

## Acceptance criteria

- **AC1.** Given <state>, when <action>, then <observable result>. *(verify: <how>)*

## Notes

<anything that helps Cody; not part of the DoR check>

## Status

**Done:** <what is finished, in plain words>
**Next:** <what the next session should do>
**Branch:** <branch name, or none>

## Signatures (story version <n>)

Rendered from the product's `dor.signers` configuration. Example with the default signers:

| Role | Lenses | Signer | Signed (version, time) |
|---|---|---|---|
| Product owner | product, design | | |
| Tech lead | architecture, security, testability | | |
