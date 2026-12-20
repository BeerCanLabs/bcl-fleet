---
kind: story
template: story-v1
version: 1
ref: "#21"
epic: "#21"
slice: browser
product: bcl-fleet
repos: [BeerCanLabs/bcl-fleet]
title: Browser checks against a broken preview
goal: As a product team, I can see a failing UI criterion with a screenshot so that Cody can fix it.
size_hours: 1
scope:
  in: ["Portal home"]
  out: ["Load checks"]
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
lenses:
  product: Fail path for browser checks.
  design: Home page.
  architecture: Preview URL only.
  security: none
  testability: Browser check against the broken fixture preview.
signatures: []
---

# Story: Browser checks against a broken preview
