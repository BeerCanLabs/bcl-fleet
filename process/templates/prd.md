---
# Machine-readable header; schema: prd.schema.json.
# The product team hands this file to Archie. Archie proposes epics and an epic map from it.
kind: prd
template: prd-v1
product: "<product-id>"
repo: "<org/repo>"            # optional; where the proposed epics will live
title: "<short title>"
scope:
  in: ["<item>"]
  out: ["<item>"]
outcomes:
  - id: "<short-id>"
    title: "<epic title: the client-facing business outcome>"
    outcome: "<what changes for users when this outcome is delivered>"
    success_measure: "<how we know it worked; observable>"
    why: "<why this outcome, why now>"
    capabilities:
      - id: "<1-5 letters or digits>"
        title: "<short name>"
        story: "<one user-facing sentence: who gets what, and why>"
        demo_line: "<what gets shown, as something a person can see>"
        depends_on: []          # capability ids in this outcome that must work first
        user_facing: true
        design: "<screens, flows, copy, states; or 'No user-facing change.'>"
        architecture: "<modules, APIs, data, rollback>"
        security: "<auth, personal data, permissions; or 'No security impact.'>"
        testability: "<how the demo is verified>"
---

# PRD: <title>

**Product:** <product-id>

## Outcomes
- <outcome title>: <what changes for users>

## Out of scope
- <item>
