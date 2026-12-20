---
kind: story
template: story-v1
version: 1
ref: "#21"
epic: "#21"
slice: tessa-gating
product: bcl-fleet
repos: [BeerCanLabs/bcl-fleet]
title: Tessa deployed and gating a story
goal: As Flow, I can gate a story on Tessa's browser and load evidence so that review starts only after QA.
size_hours: 2
scope:
  in: ["Portal home", "Register page", "Preview health"]
  out: ["Production checks"]
dependencies: []
acceptance_criteria:
  - id: AC1
    given: the preview is open
    when: a visitor opens /
    then: the page shows "Product Portal" and "Register a product"
    verify: e2e
    browser:
      - action: goto
        path: /
      - action: expect_text
        text: Product Portal
      - action: expect_text
        text: Register a product
  - id: AC2
    given: the portal home is open
    when: the visitor opens the register page
    then: the page shows "Register a product" and a Product name field
    verify: e2e
    browser:
      - action: goto
        path: /register.html
      - action: expect_text
        text: Register a product
      - action: expect_visible
        selector: input[name="name"]
  - id: AC3
    given: the preview is reachable
    when: Tessa runs smoke, load and performance checks against /health
    then: p95 latency and error rate stay within the thresholds
    verify: load
lenses:
  product: Demo that Tessa gates a story with both kinds of checks.
  design: Home and register pages.
  architecture: Preview URL only.
  security: none
  testability: Browser checks plus load checks against the fixture preview.
signatures: []
---

# Story: Tessa deployed and gating a story
