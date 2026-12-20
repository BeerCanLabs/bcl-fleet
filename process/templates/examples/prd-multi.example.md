---
kind: prd
template: prd-v1
product: widget-shop
repo: example-org/widget-shop
title: Self-serve orders and saved addresses
scope:
  in: ["Order history", "Saved delivery addresses"]
  out: ["Order cancellation"]
outcomes:
  - id: orders
    title: Customers can self-serve their orders
    outcome: Customers can see and repeat their past orders without contacting support, cutting order-status tickets.
    success_measure: Order-status support tickets fall by a third in the month after release (support dashboard).
    why: Order-status questions are the top support request.
    capabilities:
      - id: api
        title: Orders API
        story: As a signed-in customer, I can fetch only my own orders so that the shop can show my history.
        demo_line: a signed-in customer's request returns only their own orders, newest first
        depends_on: []
        user_facing: false
        design: No user-facing change.
        architecture: New GET /orders scoped to the signed-in customer.
        security: personal data; only the owner's orders.
        testability: integration tests for owner-only access.
      - id: hist
        title: Order history page
        story: As a signed-in customer, I can see my last 20 orders on my account page.
        demo_line: the account page lists the customer's 20 newest orders with date, total and status
        depends_on: [api]
        user_facing: true
        design: New list section under the profile card.
        architecture: Reads GET /orders?limit=20.
        security: personal data; only the owner's orders.
        testability: e2e lists 20 newest orders.
  - id: addr
    title: Customers can save a delivery address
    outcome: Customers can save a delivery address and reuse it at checkout without typing it again.
    success_measure: Repeat checkout completes with a saved address in under 30 seconds (checkout timing).
    why: Address re-entry is the second checkout drop-off.
    capabilities:
      - id: save
        title: Save delivery address
        story: As a signed-in customer, I can save a delivery address on my account so that checkout can reuse it.
        demo_line: the account page shows the saved delivery address after the customer saves it
        depends_on: []
        user_facing: true
        design: Address form on the account page; empty and saved states.
        architecture: Stores one address per customer; rollback is reverting the account commit.
        security: personal data (address); only the owner can read or write it.
        testability: e2e saves an address and the account page shows it.
---

# PRD: Self-serve orders and saved addresses

**Product:** widget-shop

## Outcomes
- Customers can self-serve their orders.
- Customers can save a delivery address.

## Out of scope
- Order cancellation
