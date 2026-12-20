<!-- rule-owner: agent -->
# Phase breakdown

How a PRD or product roadmap becomes a map the product trio (tech lead, PM, UX designer) can read at a glance. AI writes the code; humans have to be able to say what is shipping.

## Terminology

| Term | Meaning |
|---|---|
| **Slice** | The smallest cluster of work that can be demonstrated. One slice, one demo. |
| **Phase** | One dependency layer of an epic, not a time box. The minimum number of phases equals the longest chain of dependent slices. A slice with no dependencies is phase 1; every other slice is in phase `1 + the latest phase among its dependencies`. |
| **Epic map** | The picture of an epic's slices, phases and dependencies, approved by the product team. See [epic-map.md](epic-map.md). |
| **Phase demo** | The human checkpoint at the end of each phase. |

A phase is not a calendar slot and not a time box. It is the ordering the dependency graph forces. The minimum
number of phases for an epic equals the longest chain of dependent slices on its map. An epic may be one
demonstrable chunk (one phase) or many. Phase count never comes from a calendar or an estimate.

Dependent slices are a chain and must be demonstrated in order: each demo is accepted before the slice that
depends on it starts. Independent slices can be worked and demonstrated at any time without waiting. A slice does
not wait for an unrelated slice in an earlier phase. Slices in the same phase have no dependency between them and
may be worked in parallel, each branch on its own fleet instantiation. Before that fan-out, pin every shared
cross-slice name in the epic map's `shared_contract` ([epic-map.md](epic-map.md#parallel-build-naming-consistency)).
The phase stays the grouping and the demo unit: each slice is one demo the product owner accepts.

## Initiative

The hierarchy is Initiative, then Epics, then Slices and their Demos. Phases are the order the dependencies force, never sprints.

- **Trigger.** Create an Initiative only when a body of work needs **2 or more Epics** to deliver one coherent outcome.
- **One epic, no Initiative.** If a PRD or request fits cleanly inside 1 Epic, skip the Initiative entirely and create the Epic directly. Do not add a wrapper layer for its own sake.
- **PRD mapping.** By default, a well-scoped PRD maps 1:1 to either an Epic (single-epic scope) or an Initiative (multi-epic scope).
- **Splitting.** Archie proposes splitting one PRD or document into **multiple Initiatives** only when it bundles genuinely unrelated outcomes with separate dependency graphs: different goals, independent release tracks, and no shared dependency chain.

An Initiative Map uses the same rows-and-columns swim-lane picture as an epic map: epics are the boxes, dependency layers are the columns, and parallel tracks and merge rows are the swim lanes. Each epic box links to that epic's Epic Map, and each Epic Map that belongs to an Initiative carries a link back to its parent Initiative Map.

An Initiative Map is informational only and has no approval gate. Only the nested Epics and their Epic Maps require product-team approval.

## Pipeline

1. **PRD or roadmap arrives.** The product team brings intent, not a task list. The structured form is [templates/prd.md](templates/prd.md).
2. **Archie breaks it into epics.** Archie proposes each epic and its epic map and sends the packet to the team for approval ([grooming.md](grooming.md#archie-proposes-epics-from-a-prd)). The team agrees on each epic and on the **client-facing business outcome** that epic delivers. No epic without that outcome. If the work needs 2 or more epics for one coherent outcome, Archie names an Initiative above them; if it fits in 1 epic, there is no Initiative ([Initiative](#initiative)).
3. **The product team approves the epic and the map.** An approval counts only under [approval.md](approval.md). Until the epic and its map are approved at their current versions, Archie refuses to break the epic into stories ([grooming.md](grooming.md#only-approved-epics-move-on)).
4. **Each approved epic becomes user stories**, split into:
   - **Asked-for value**: what the client asked to see.
   - **Prerequisites**: work the client needs but did not ask for (for example, sign-in). These sit on the map explicitly so they are not a surprise.
   Each story is tagged `frontend` or `backend`. When a feature needs both an API and a UI, the contract story
   comes first and the UI story depends on it. Independent stories can run in parallel. See [frontend.md](frontend.md).
5. **Archie draws the epic map**: stories are cut into slices, dependencies are written down, and phases fall out of the dependencies ([epic-map.md](epic-map.md)). The minimum number of phases is the longest chain of dependent slices (`phase = 1 + the latest phase among a slice's dependencies`). Do not add a phase to fill a calendar or to match an estimate.
6. **Rev reviews the epic, then the product team approves the map.** The review is the same two-pass round as a
   story pull request. Until the review is clean and the team approves, none of the epic's stories can be planned
   into a phase. Until the epic and its map are approved at their current versions, Archie refuses to break the epic into stories.
7. **Each phase runs** ([phases.md](phases.md)): the owner starts it, Flow plans the slices whose dependencies are already accepted, the work runs, and each slice is demoed and accepted. A later slice does not wait for unrelated slices in an earlier phase.
8. **Human checkpoint.** At every phase demo, product leadership sees what is working and decides whether delivery is on track.

Output: the epic map. Each node is one slice and one demo, labelled with something someone can see, not the technical
work behind it. Edges are dependencies. Audience: tech lead, PM, UX designer.

## Phases are the longest chain

The minimum number of phases for an epic equals the longest chain of dependent slices on its epic map. Phases are
not time boxes. They are the ordering the dependency graph forces. A slice with no dependencies is phase 1. Every
other slice is in phase `1 + the latest phase among its dependencies`. That derivation is the longest chain. An
epic may be one demonstrable chunk (one phase) or many. The count never comes from a calendar or an estimate.

Dependent slices are demonstrated in order. A slice starts only once every slice it depends on has been demoed and
accepted. Independent slices can be worked and demonstrated at any time without waiting. A slice does not wait for
an unrelated slice in an earlier phase. The phase stays the grouping and the demo unit.

## Time box is optional

`phase.duration_hours` has no default. It is unset unless the product owner sets a time box for that phase at
phase start, recorded on the phase issue. The range, when a number is set, lives in [tunables.md](tunables.md) and
`portal/src/config/schema.ts` (that table wins). Code must not hard-code a duration. When the value is unset, the
phase runs until its slices are demoed and accepted. Story estimates may be summed for the owner, and work is not
refused, trimmed, or split to fit a clock. When the owner sets a time box, planning accepts only stories expected
to finish inside it. Spend caps use `phase.budget_usd` and `phase.budget_warn_pct` the same way as before (a cap
only when the product sets one).

How an on-demand phase is scheduled, planned, demoed and retro'd is in [phases.md](phases.md). This file is the breakdown method that feeds that loop.
