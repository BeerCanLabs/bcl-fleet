---
kind: epic
template: epic-v1
version: 1
number: 40
product: widget-shop
title: Customers can self-serve their orders
outcome: Customers can see and repeat their past orders without contacting support, cutting order-status tickets.
success_measure: Order-status support tickets fall by a third in the month after release (support dashboard).
scope:
  in: ["Orders API for the signed-in customer", "Order history on the account page", "Reorder from history"]
  out: ["Order cancellation", "Returns"]
stories: ["#41", "#42", "#43"]
epic_map: "docs/epic-maps/epic-40.yaml"
lenses:
  product: Order-status questions are the top support request; self-service is the smallest fix.
signatures:
  - role: product_owner
    signer: pat.po
    lenses: [product]
    version: 1
---

# Epic: Customers can self-serve their orders

**Outcome:** Customers can see and repeat their past orders without contacting support, cutting order-status tickets.
**Success measure:** Order-status support tickets fall by a third in the month after release (support dashboard).

## Epic map

The map is `docs/epic-maps/epic-40.yaml` (this example: [epic-map-40.yaml](epic-map-40.yaml)); the SVG and table beside it
are generated.

## Stories
- #41 Orders API
- #42 Show order history on the account page
- #43 Reorder from history

## Out of scope
- Order cancellation
- Returns
