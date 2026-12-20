---
kind: prd
template: prd-v1
product: widget-shop
repo: example-org/widget-shop
title: Customers can self-serve their orders
scope:
  in: ["Orders API for the signed-in customer", "Order history on the account page", "Reorder from history"]
  out: ["Order cancellation", "Returns"]
outcomes:
  - id: orders
    title: Customers can self-serve their orders
    outcome: Customers can see and repeat their past orders without contacting support, cutting order-status tickets.
    success_measure: Order-status support tickets fall by a third in the month after release (support dashboard).
    why: Order-status questions are the top support request; self-service is the smallest fix.
    capabilities:
      - id: api
        title: Orders API
        story: As a signed-in customer, I can fetch only my own orders so that the shop can show my history.
        demo_line: a signed-in customer's request returns only their own orders, newest first
        depends_on: []
        user_facing: false
        design: No user-facing change.
        architecture: New GET /orders?limit=20 scoped to the signed-in customer; rollback is reverting the API commit.
        security: personal data (order history); only the owner's orders, enforced server-side.
        testability: integration tests for owner-only access and newest-first order.
      - id: hist
        title: Order history page
        story: As a signed-in customer, I can see my last 20 orders on my account page so that I can track purchases without emailing support.
        demo_line: the account page lists the customer's 20 newest orders with date, total and status
        depends_on: [api]
        user_facing: true
        design: New list section under the profile card; empty and loading states.
        architecture: Reads GET /orders?limit=20; no schema change; rollback is reverting the UI commit.
        security: personal data (order history); only the owner's orders, enforced server-side.
        testability: e2e opens /account as the seeded test user and lists 20 newest orders.
      - id: reord
        title: Reorder from history
        story: As a signed-in customer, I can reorder a past order with one click so that I can buy the same items again.
        demo_line: clicking reorder on a past order puts the same items in the cart
        depends_on: [api]
        user_facing: true
        design: Reorder button on each history row; confirmation copy on the cart.
        architecture: Adds items from the past order to the existing cart; rollback is reverting the UI commit.
        security: only the owner's past order can be reordered.
        testability: e2e clicks reorder and the cart shows the same items.
---

# PRD: Customers can self-serve their orders

**Product:** widget-shop

## Outcomes
- Customers can self-serve their orders: see and repeat past orders without contacting support.

## Out of scope
- Order cancellation
- Returns
