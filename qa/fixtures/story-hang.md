---
kind: story
template: story-v1
version: 1
ref: "#21"
epic: "#21"
slice: browser
product: bcl-fleet
repos: [BeerCanLabs/bcl-fleet]
title: Browser checks against a hanging preview
goal: As a product team, I can see a timed-out UI criterion so that a hung preview cannot stall QA.
size_hours: 1
scope:
  in: ["Timeout"]
  out: ["Load checks"]
dependencies: []
acceptance_criteria:
  - id: AC1
    given: the preview hangs
    when: a visitor opens /hang
    then: the page shows "Product Portal"
    verify: e2e
    browser:
      - action: goto
        path: /hang
      - action: expect_text
        text: Product Portal
lenses:
  product: Timeout path for browser checks.
  design: Hang route.
  architecture: Preview URL only.
  security: none
  testability: Browser check timeout against /hang.
signatures: []
---

# Story: Browser checks against a hanging preview
