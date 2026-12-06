# Delivery workflow

```
Product registered (portal) -> Story drafted -> DoR signed by the product's signers -> Ready
  -> Flow assigns to Cody (in the current sprint) -> Cody opens PR (Closes #story)
  -> Rev quality gate (quality-dial.md) -> clean + green CI -> Flow merges at the reviewed head SHA
  -> DoD checked -> story Done -> shown at the sprint demo
```

Events, not polling: every step is triggered by an event (issue labeled, PR opened/updated, check completed,
review submitted, helper finished, sprint started). The event names are defined in `harness/contract.md`.

Send-back loop: kept blocker/bug findings go back to Cody. After 3 send-backs Cody closes the PR, writes a rethink
note on the story, and opens a new PR. Nits never send a PR back.

Rebase rule: a clean rebase keeps the approval; a conflict resolution that changes code needs a fresh review.

Work outside the loop (hotfixes, fixes to the jury itself) still gets an issue and a board card linked to the PR.
