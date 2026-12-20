---
kind: story
template: story-v1
version: 1
ref: "#41"
epic: "#40"
slice: A
layer: backend
api_contract:
  role: defines
  name: GET /orders?limit=20
product: widget-shop
repos: [example-org/widget-shop]
title: Orders API for the signed-in customer
goal: As a signed-in customer, I can fetch my last 20 orders from the orders API so that the account page can list them.
size_hours: 3
scope:
  in: ["GET /orders?limit=20 returning only the caller's orders, newest first"]
  out: ["Order history UI", "Reorder"]
dependencies: []
acceptance_criteria:
  - id: AC1
    given: a signed-in customer with 25 orders
    when: they request GET /orders?limit=20
    then: the response lists the 20 newest orders, newest first, each with date, total and status
    verify: integration
    evidence: api/orders.test.ts "lists 20 newest"
  - id: AC2
    given: a customer who is not signed in
    when: they request GET /orders?limit=20
    then: the API returns status 401 and no order data
    verify: integration
lenses:
  product: Prerequisite for the account-page list; smallest slice is the read API.
  design: No user-facing change.
  architecture: New GET /orders?limit=20; reads the existing orders table; rollback is reverting the API commit.
  security: personal data (order history); only the owner's orders, enforced server-side. Strict review.
  testability: Two integration tests; smoke check in DevSpace calls GET /orders?limit=20 as the seeded test user.
signatures:
  - role: product_owner
    signer: pat.po
    lenses: [product, design]
    version: 1
    signed_at: "2026-12-06T20:10:00Z"
  - role: tech_lead
    signer: tl.lee
    lenses: [architecture, security, testability]
    version: 1
    signed_at: "2026-12-06T20:30:00Z"
---

# Story: Orders API for the signed-in customer

(body omitted in the example)
