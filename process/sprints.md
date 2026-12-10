# Sprints

How a PRD is broken into the work that fills these timeboxes is in [sprint-breakdown.md](sprint-breakdown.md). A sprint here is a **shippable timebox**; its length is `sprint.duration_hours` ([tunables.md](tunables.md)).

## On demand, not on a calendar

A sprint is a **block of time the product owner schedules**, not a recurring calendar slot. There is no sprint
until the PO starts one. Two sprints can be a day apart or a month apart.

## Duration sizes the stories

- `sprint_duration_hours` (default **4**) is the length of the block.
- Flow only plans stories it expects to finish (reach Done: merged, and deployed to the configured environment when
  the product deploys) inside the block, using the story's size estimate. A story too big for one sprint is not
  Ready: it is split first (Archie or the author).
- The PO's availability for the demo sets the end of the block, so the demo happens live.

## Budget caps spend

- `sprint_budget_usd` (default **unset** = no cap; a product that sets it gets a hard cap) is the most the fleet may
  spend on model and compute calls during the sprint.
- Flow tracks spend against the cap. At `sprint_budget_warn_pct` (default **80**) Flow warns the PO on the sprint
  issue. At 100% Flow stops assigning new stories; work in flight may finish its current review round, then stops.
- Raising the cap mid-sprint is a PO decision recorded on the sprint issue.

## One sprint, one sprint issue

Each sprint gets exactly one issue on the product's board ([templates/sprint.md](templates/sprint.md)):

| Phase | Sprint issue status |
|---|---|
| Planning and the block itself | *Current Sprint* |
| Demo and retro | *In Review* |
| Retro closed | *Done* |

A coordination issue may link several sprints but never stands in for a sprint issue.

## Planning before, demo after

1. **Planning** (start of the block). Flow proposes Ready stories — across one or more slices that have **no undelivered upstream slice dependencies** (plus any standalone stories), see [sprint-breakdown.md](sprint-breakdown.md) — that fit `sprint_duration_hours` and `sprint_budget_usd`. Multiple unblocked slices can be worked on in the same sprint. The PO confirms or trims. The confirmed list and the budget go on the sprint issue.
2. **The block.** Flow runs the delivery loop ([workflow.md](workflow.md)).
3. **Demo** (end of the block). Flow shows every **slice** whose stories all reached Done during the sprint (plus any standalone Done stories, merged and deployed with a passing smoke check when the product deploys). The PO accepts or reopens them and uses the demo to course-correct upcoming slices on the epic map. When every story in an epic reaches Done, the epic is delivered.
4. **Retro.** Carry-overs (with why), spend versus budget, and any process change. Process changes are made by PR to
   this repo or the product's configuration, never silently.

## Other rules

- **Carry-over:** a story not Done at sprint end returns to the backlog as Next Sprint with a note on why.
- **Board views are the owner's.** Agents move cards and set fields; they never create or edit board views.
