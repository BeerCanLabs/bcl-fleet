---
kind: story
template: story-v1
version: 1
ref: "#43"
epic: "#40"
slice: B
product: widget-shop
repos: [example-org/widget-shop]
title: Add a notifications screen
goal: As a signed-in customer, I can open a new notifications screen so that I can see unread alerts without leaving the shop.
size_hours: 3
scope:
  in: ["New notifications screen", "Empty state"]
  out: ["Notification settings", "Email delivery"]
dependencies: []
ui:
  new_screen: true
  screen: Notifications
acceptance_criteria:
  - id: AC1
    given: a signed-in customer with unread notifications
    when: they open the notifications screen
    then: each unread notification is listed with its title and time
    verify: e2e
    evidence: e2e/notifications.spec.ts "lists unread"
lenses:
  product: Unread alerts are currently only in email; smallest slice is a read-only screen.
  design: Adds a new screen named Notifications, with an empty state when there are no alerts.
  architecture: Reads existing GET /notifications; no schema change; rollback is reverting the UI commit.
  security: personal data (notification titles); only the owner's notifications, enforced server-side. Strict review.
  testability: Browser tests for the list and the empty state.
signatures: []
---

# Story: Add a notifications screen

**Goal:** As a signed-in customer, I can open a new notifications screen so that I can see unread alerts without leaving the shop.

## Acceptance criteria

- **AC1.** Given a signed-in customer with unread notifications, when they open the notifications screen, then each unread notification is listed with its title and time. *(verify: e2e)*
