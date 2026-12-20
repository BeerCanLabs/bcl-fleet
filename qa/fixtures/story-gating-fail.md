---
kind: story
template: story-v1
version: 1
ref: "#21"
epic: "#21"
slice: tessa-gating
product: bcl-fleet
repos: [BeerCanLabs/bcl-fleet]
title: Tessa sends a failing story back to Cody
goal: As Flow, I can send a story back when Tessa's UI evidence fails.
size_hours: 1
scope:
  in: ["Portal home", "Preview health"]
  out: ["Production checks"]
dependencies: []
acceptance_criteria:
  - id: AC1
    given: the preview is open
    when: a visitor opens /
    then: the page shows "Register a product"
    verify: e2e
    browser:
      - action: goto
        path: /
      - action: expect_text
        text: Register a product
  - id: AC2
    given: the preview is reachable
    when: Tessa runs smoke checks against /health
    then: p95 latency and error rate stay within the thresholds
    verify: smoke
lenses:
  product: Fail path for Flow gating.
  design: Home page.
  architecture: Preview URL only.
  security: none
  testability: Browser fail plus load checks.
signatures: []
---

# Story: Tessa sends a failing story back to Cody
