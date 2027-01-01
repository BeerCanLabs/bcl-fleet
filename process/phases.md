<!-- rule-owner: agent -->
<!-- rule-for: flow, archie -->
# Phases
<!-- rule-for: flow, archie -->

A **phase** is one dependency layer of an **approved epic map** ([epic-map.md](epic-map.md)). It is the grouping
and the demo unit for the slices the map places there. It is not a time box and not a calendar slot. The minimum
number of phases in an epic equals the longest chain of dependent slices on that map. That count is derived from
the chain (`phase = 1 + the latest phase among a slice's dependencies`; a slice with none is phase 1), never from
a calendar or an estimate. An epic may be one demonstrable chunk (one phase) or many.

Each slice ends with a live demo. A slice may start once every demo it needs is [green](#when-a-demo-is-green). It does
not wait for unrelated slices, including other slices in an earlier phase. Independent slices can be worked and
demonstrated at any time without waiting. Dependent slices are a chain: the demos a slice needs are green before it
starts.

How a PRD becomes epics and maps is in [phase-breakdown.md](phase-breakdown.md). An optional time box, set only
when the product owner wants one for this phase, is `phase.duration_hours` ([tunables.md](tunables.md)).

```mermaid
flowchart LR
  A[Epic map<br/>approved by the product team] --> B[Phase planning]
  B --> C[The phase<br/>Flo runs the delivery loop]
  C --> D[Slice demos<br/>each one turns green]
  D --> E[Retro]
  E -- next slices whose<br/>demos are green --> B
```

## On demand, not on a calendar

There is no phase until the product owner starts one. The owner chooses when. Two phases can be a day apart or a
month apart. Nothing on a clock opens the next phase.

A slice may be assigned only after the demos of every slice in its `depends_on` list are green. Slices with
no dependency between them do not wait for each other. The phase stays the grouping the map computed and the unit
the phase issue tracks. It is not a gate that holds every later slice until every demo in the previous phase is
green.

## When a demo is green
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie -->

Decided by Dale Sackrider, December 28, 2026.

- **A demo that needs no person** (DETERMINISTIC on the map) is green when its stories are Done and its own checks have
  passed. Nobody has to accept it.
- **A demo that needs a person** (INTERACTIVE; newer maps say User-facing) is green only when that interaction has taken place and was signed off,
  after its stories are Done and its checks have passed. The product team says what the interaction is. Anyone on the
  product team may sign off, or let someone else do it for the team, including an agent. That sign-off counts fully.
- **Work that needs a demo may start as soon as that demo is green.**

The Product Portal keeps the record and shows it on the map's page ([map-progress.md](../docs/map-progress.md)). A demo
stops being green when one of its stories is reopened or added, its checks fail, or the team takes the sign-off back.

## What goes in a phase

The phase holds the slices the approved epic map puts in that phase, and the stories behind them. The map decides
the scope; planning does not move a slice to another phase to balance a clock or a load. Only Ready stories enter
a phase, and Ready includes the epic gate ([definition-of-ready.md](definition-of-ready.md#the-epic-gate)).

When this phase has no time box, a slice is not cut smaller, refused, or split to fit a duration. When the owner
has set a time box and a slice does not fit it, the slice is cut smaller on the map and the map is approved again
([epic-map.md](epic-map.md#approval-gate)).

## Time box is optional

- `phase.duration_hours` has no default. It stays unset unless the product owner sets a time box for this phase
  at phase start. Flo records the value, or that it is unset, on the phase issue. Code reads that record and
  never fills in a duration.
- When it is unset, the phase runs until each of its demos is green.
  Flo may add up the stories' size estimates and tell the owner roughly how long those slices should take. It
  does not refuse, trim, or split work to fit a time box that was not set.
- When the owner sets one, Flo only plans stories it expects to finish (reach Done: merged, and deployed to the
  configured environment when the product deploys) inside that box, using each story's size estimate. A story too
  big for that box is not Ready: it is split first (Archie or the author), and the epic map is updated to match.
- The demo is live either way. A demo that needs a person happens when that person has time. A time box, if set, limits what
  planning accepts. It does not replace the demo, and it does not make the next slice wait for unrelated work.

## Budget caps spend
<!-- rule-owner: dale -->
<!-- rule-for: flow, cody, rev, tessa, thanos -->

- `phase.budget_usd` (default **unset** = no cap; a product that sets it gets a hard cap) is the most the fleet may
  spend on model and compute calls during the phase.
- Flo tracks spend against the cap. At `phase.budget_warn_pct` (default **80**) Flo warns the PO on the phase
  issue. At 100% Flo stops assigning new stories; work in flight may finish its current review round, then stops.
- Raising the cap mid-phase is a PO decision recorded on the phase issue.

## One phase, one phase issue

Each phase gets exactly one tracking issue on the product's board ([templates/phase.md](templates/phase.md)). Flo
opens it when the owner starts the phase and closes it when the phase's stories are Done and its demos are green. The
epic's issue closes when all its phases are done. A retro can come later and holds neither. When a demo or story is open
again, so are they. The time box, if the owner set one, is recorded on this issue at phase start. Unset means the phase
has no time box. Its board status moves through three stages:

| Stage | Phase issue status |
|---|---|
| Planning and the work itself | in progress (the board's "current" status) |
| Demos | *In Review* |
| Every story Done, every demo green | *Done* |

The board's status option names belong to the adopter's board; the fleet maps them and never renames them. A
coordination issue may link several phases but never stands in for a phase issue. The epic map's phase number and
the epic issue are named on the phase issue.

## Planning before, demo after

1. **Phase planning** (when the owner starts the phase). Flo takes the approved map's slices for this phase,
   checks every story is Ready, and checks the stories against `phase.budget_usd`. If the phase issue records a
   time box, Flo also checks the stories fit `phase.duration_hours`, and the owner confirms or sends a slice back
   to be cut smaller. If no time box is set, Flo reports the sum of the size estimates and does not drop, trim,
   or split stories to fit a clock. The confirmed list, the estimate, the time box or "unset", and the budget go
   on the phase issue.
2. **The work.** Flo runs the delivery loop ([workflow.md](workflow.md)). A slice is assigned only once the
   demos it needs are green.
3. **Demos.** Flo shows each slice's demo: what the map's "Working at end of phase" line promised for this layer,
   running. Each story that is Done is shown (merged, and deployed with a passing smoke check when the product
   deploys). A demo that needs a person is signed off or its work is reopened. With no time box, the phase runs until
   those demos are green. With a time box, the demos are still live; planning had already kept the stories inside the box.
4. **Retro.** It holds no issue open. Carry-overs (with why), spend versus budget, and any process change. Process
   changes are made by PR to this repo or the product's configuration, never silently.

## Other rules

- **Carry-over:** a story not Done when its slice's demo is due returns to the backlog with a note on why. If the
  carry-over moves a slice's demo to a later phase, the epic map changes and needs approval again.
- **Board views are the owner's.** Agents move cards and set fields; they never create or edit board views.
