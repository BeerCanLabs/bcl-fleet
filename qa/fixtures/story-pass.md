---
kind: story
template: story-v1
version: 1
ref: "#21"
epic: "#21"
slice: browser
product: bcl-fleet
repos: [BeerCanLabs/bcl-fleet]
title: Browser checks against the Product Portal preview
goal: As a product team, I can see UI acceptance criteria checked in a browser so that review starts with evidence.
size_hours: 2
scope:
  in: ["Portal home", "Register page"]
  out: ["Load checks"]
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
    given: the checker is a pure function
    when: unit tests run
    then: they return status 0
    verify: unit
lenses:
  product: Smallest UI slice for Tessa browser checks.
  design: Home and register pages.
  architecture: Preview URL only.
  security: none
  testability: Browser checks against the fixture preview.
signatures: []
---

# Story: Browser checks against the Product Portal preview
