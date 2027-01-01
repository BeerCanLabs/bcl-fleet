---
kind: story
template: story-v1
version: 2
ref: "#42"
epic: "#40"
slice: B
layer: frontend
api_contract:
  role: consumes
  name: GET /orders?limit=20
  defined_by: "#41"
product: widget-shop
repos: [example-org/widget-shop]
title: Show order history on the account page
goal: As a signed-in customer, I can see my last 20 orders on my account page so that I can track purchases without emailing support.
size_hours: 3
scope:
  in: ["Account page order list (newest first, 20 max)", "Empty state"]
  out: ["Order cancellation", "Pagination beyond 20"]
dependencies: ["#41 (orders API contract, merged)"]
acceptance_criteria:
  - id: AC1
    given: a signed-in customer with 25 orders
    when: they open /account
    then: the page shows "Your orders" and the 20 newest orders are listed, newest first, each with date, total and status
    verify: e2e
    evidence: e2e/account-orders.spec.ts "lists 20 newest"
  - id: AC2
    given: a signed-in customer with no orders
    when: they open /account
    then: the page shows "No orders yet" and a link to the shop
    verify: visual
  - id: AC3
    given: a customer who is not signed in
    when: they request /account
    then: they are redirected to sign-in and no order data is returned
    verify: integration
lenses:
  product: Top support request last month; smallest slice is read-only list.
  design: New list section under the profile card; empty and loading states per design file v3. Accessibility WCAG 2.2 AA; keyboard and screen reader can reach each row.
  architecture: Reads existing GET /orders?limit=20; no schema change; rollback is reverting the UI commit.
  security: personal data (order history); only the owner's orders, enforced server-side. Strict review.
  testability: Two e2e specs, one visual check of the empty state, and one integration test; Tessa does the browser check where it is deployed; smoke check in DevSpace opens /account as the seeded test user.
signatures:
  - role: product_owner
    signer: pat.po
    lenses: [product, design]
    version: 2
    signed_at: "2026-12-06T20:10:00Z"
  - role: tech_lead
    signer: tl.lee
    lenses: [architecture, security, testability]
    version: 2
    signed_at: "2026-12-06T20:30:00Z"
---

# Story: Show order history on the account page

(body omitted in the example)
