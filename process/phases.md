<!-- rule-owner: agent -->
# Phases

A **phase** is one dependency layer of an **approved epic map** ([epic-map.md](epic-map.md)). It ends with a demo of what
is working. The phase's time box is `phase.duration_hours` ([tunables.md](tunables.md)). How a PRD becomes epics and
maps is in [phase-breakdown.md](phase-breakdown.md).

```mermaid
flowchart LR
  A[Epic map<br/>approved by the product team] --> B[Phase planning]
  B --> C[The phase<br/>Flow runs the delivery loop]
  C --> D[Phase demo<br/>what is working now]
  D --> E[Retro]
  E -- next layer --> B
```

## On demand, not on a calendar

A phase is a **block of time the product owner schedules**, not a recurring calendar slot. There is no phase until the
PO starts one. Two phases can be a day apart or a month apart. Phase N of a map can start only when phase N-1 has been
demoed and accepted, because phase N's slices depend on what phase N-1 delivers.

## What goes in a phase

The phase holds the slices the approved epic map puts in that phase, and the stories behind them. The map decides
the scope; planning does not move a slice to another phase. If a slice does not fit, the slice is cut smaller on the
map and the map is approved again ([epic-map.md](epic-map.md#approval-gate)). Only Ready stories enter a phase, and
Ready includes the epic gate ([definition-of-ready.md](definition-of-ready.md#the-epic-gate)).

## Duration sizes the stories

- `phase.duration_hours` (default **4**) is the length of the block.
- Flow only plans stories it expects to finish (reach Done: merged, and deployed to the configured environment when
  the product deploys) inside the block, using the story's size estimate. A story too big for one phase is not
  Ready: it is split first (Archie or the author), and the epic map is updated to match.
- The PO's availability for the demo sets the end of the block, so the demo happens live.

## Budget caps spend
<!-- rule-owner: dale -->

- `phase.budget_usd` (default **unset** = no cap; a product that sets it gets a hard cap) is the most the fleet may
  spend on model and compute calls during the phase.
- Flow tracks spend against the cap. At `phase.budget_warn_pct` (default **80**) Flow warns the PO on the phase
  issue. At 100% Flow stops assigning new stories; work in flight may finish its current review round, then stops.
- Raising the cap mid-phase is a PO decision recorded on the phase issue.

## One phase, one phase issue

Each phase gets exactly one tracking issue on the product's board ([templates/phase.md](templates/phase.md)). Flow
opens it at phase start and closes it after the retro. Its board status moves through three stages:

| Stage | Phase issue status |
|---|---|
| Planning and the block itself | in progress (the board's "current" status) |
| Demo and retro | *In Review* |
| Retro closed | *Done* |

The board's status option names belong to the adopter's board; the fleet maps them and never renames them. A
coordination issue may link several phases but never stands in for a phase issue. The epic map's phase number and
the epic issue are named on the phase issue.

## Planning before, demo after

1. **Phase planning** (start of the block). Flow takes the approved map's slices for this phase, checks every story is
   Ready, and checks the stories fit `phase.duration_hours` and `phase.budget_usd`. The PO confirms or sends a slice
   back to be cut smaller. The confirmed list and the budget go on the phase issue.
2. **The block.** Flow runs the delivery loop ([workflow.md](workflow.md)).
3. **Phase demo** (end of the block). Flow shows each slice's demo: what the map's "Working at end of phase" line
   promised, running. Each story that is Done is shown (merged, and deployed with a passing smoke check when the
   product deploys). The PO accepts or reopens each one.
4. **Retro.** Carry-overs (with why), spend versus budget, and any process change. Process changes are made by PR to
   this repo or the product's configuration, never silently.

## Other rules

- **Carry-over:** a story not Done at phase end returns to the backlog with a note on why. If the
  carry-over moves a slice's demo to a later phase, the epic map changes and needs approval again.
- **Board views are the owner's.** Agents move cards and set fields; they never create or edit board views.
