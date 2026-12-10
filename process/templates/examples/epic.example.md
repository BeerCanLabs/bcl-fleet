---
kind: epic
template: epic-v1
version: 1
product: widget-shop
title: Customer order tracking on account page
outcome: Signed-in customers can view order history, filter by status, and track shipments without contacting support.
success_measure: Support tickets asking "where is my order?" drop by 40% within 30 days of launch.
scope:
  in: ["Account order list", "Order status filter", "Carrier tracking lookup", "Live shipment drawer"]
  out: ["Order cancellation", "Self-service returns"]
stories: ["#41", "#42", "#43", "#44", "#45", "#46"]
slices:
  - id: S1
    title: Orders API and account list
    demo: Signed-in customer opens /account and sees their 20 newest orders with date, total, and status.
    stories: ["#41", "#42"]
    depends_on: []
  - id: S2
    title: Filter orders by status
    demo: Customer selects a status filter on /account and sees only matching orders displayed.
    stories: ["#43"]
    depends_on: ["S1"]
  - id: S3
    title: Carrier tracking lookup service
    demo: Customer enters a tracking code on /track and sees live carrier checkpoint events.
    stories: ["#44"]
    depends_on: []
  - id: S4
    title: End-to-end order tracking drawer
    demo: Customer opens an order on /account and sees filtered order details with embedded shipment checkpoints.
    stories: ["#45", "#46"]
    depends_on: ["S2", "S3"]
lenses:
  product: Top support driver last quarter; slicing lets product leadership review account orders and carrier tracking independently before integrating them.
signatures:
  - role: product_owner
    signer: pat.po
    lenses: [product]
    version: 1
    signed_at: "2026-12-06T20:10:00Z"
---

# Epic: Customer order tracking on account page

**Outcome:** Signed-in customers can view order history, filter by status, and track shipments without contacting support.
**Success measure:** Support tickets asking "where is my order?" drop by 40% within 30 days of launch.

## Slice map

<!-- fleet-epic-map:start -->
**Epic status:** In progress (0/4 slices delivered · 0/6 stories Done)
**Sizing:** 3-sprint epic (dependency chain: S1 -> S2 -> S4; 3 sprints remaining · 0h total across 6 stories; sprint block 4h)
**Ready for next sprint:** S1, S3 (can share a sprint; sprint review demos all finished slices)

```mermaid
flowchart LR
  slice_S1["S1 · Wave 1<br/>Orders API and account list<br/>#41, #42"]
  slice_S2["S2 · Wave 2<br/>Filter orders by status<br/>#43"]
  slice_S3["S3 · Wave 1<br/>Carrier tracking lookup service<br/>#44"]
  slice_S4["S4 · Wave 3<br/>End-to-end order tracking drawer<br/>#45, #46"]
  slice_S1 --> slice_S2
  slice_S2 --> slice_S4
  slice_S3 --> slice_S4
  classDef done fill:#2e7d32,color:#fff,stroke:#1b5e20;
  classDef now fill:#f9a825,color:#000,stroke:#f57f17;
  classDef ready fill:#1565c0,color:#fff,stroke:#0d47a1;
  classDef next fill:#eceff1,color:#000,stroke:#90a4ae;
  class slice_S1,slice_S3 ready
  class slice_S2,slice_S4 next
```

| Slice | Wave | Demonstrable moment (sprint review demo) | Stories | Size (h) | Depends on | Status |
|---|---|---|---|---|---|---|
| S1 (Orders API and account list) | 1 | Signed-in customer opens /account and sees their 20 newest orders with date, total, and status. | #41, #42 | — | — | Ready |
| S2 (Filter orders by status) | 2 | Customer selects a status filter on /account and sees only matching orders displayed. | #43 | — | S1 | Blocked |
| S3 (Carrier tracking lookup service) | 1 | Customer enters a tracking code on /track and sees live carrier checkpoint events. | #44 | — | — | Ready |
| S4 (End-to-end order tracking drawer) | 3 | Customer opens an order on /account and sees filtered order details with embedded shipment checkpoints. | #45, #46 | — | S2, S3 | Blocked |

<!-- fleet-epic-map {"v":1,"epic_delivered":false,"min_sprints":3,"remaining_min_sprints":3,"critical_chain":["S1","S2","S4"],"ready_slices":["S1","S3"],"total_story_hours":0,"slices":[{"id":"S1","wave":1,"remaining_wave":1,"status":"ready","stories":["#41","#42"],"depends_on":[]},{"id":"S2","wave":2,"remaining_wave":2,"status":"blocked","stories":["#43"],"depends_on":["S1"]},{"id":"S3","wave":1,"remaining_wave":1,"status":"ready","stories":["#44"],"depends_on":[]},{"id":"S4","wave":3,"remaining_wave":3,"status":"blocked","stories":["#45","#46"],"depends_on":["S2","S3"]}]} -->
<!-- fleet-epic-map:end -->

## Stories
- #41 Orders read endpoint (prerequisite)
- #42 Show order history on the account page
- #43 Filter account orders by status
- #44 Carrier tracking lookup service
- #45 Shipment checkpoint API bridge
- #46 Order tracking drawer on /account

## Out of scope
- Order cancellation
- Self-service returns

## Signatures (epic version 1)
| Role | Lenses | Signer | Signed |
|---|---|---|---|
| Product owner | product | pat.po | 2026-12-06T20:10:00Z |
