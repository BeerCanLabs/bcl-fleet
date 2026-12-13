<!-- rule-owner: agent -->
# Phase breakdown

How a PRD or product roadmap becomes a map the product trio (tech lead, PM, UX designer) can read at a glance. AI writes the code; humans have to be able to say what is shipping.

## Terminology

| Term | Meaning |
|---|---|
| **Slice** | The smallest cluster of work that can be demonstrated. One slice, one demo. |
| **Phase** | One dependency layer of an epic: every slice whose dependencies are all in earlier phases. A phase ends with a demo of what is working. |
| **Epic map** | The picture of an epic's slices, phases and dependencies, approved by the product team. See [epic-map.md](epic-map.md). |
| **Phase demo** | The human checkpoint at the end of each phase. |

A phase is not a calendar slot. Slices in the same phase are independent of each other and may be worked in parallel,
each branch on its own fleet instantiation. They join at the phase demo.

## Pipeline

1. **PRD or roadmap arrives.** The product team brings intent, not a task list.
2. **Archie breaks it into epics.** The team agrees on each epic and on the **client-facing business outcome** that epic delivers. No epic without that outcome.
3. **Each epic becomes user stories**, split into:
   - **Asked-for value**: what the client asked to see.
   - **Prerequisites**: work the client needs but did not ask for (for example, sign-in). These sit on the map explicitly so they are not a surprise.
4. **Archie draws the epic map**: stories are cut into slices, dependencies are written down, and phases fall out of the dependencies ([epic-map.md](epic-map.md)).
5. **The product team approves the map.** Until then, none of the epic's stories can be planned into a phase.
6. **Each phase runs** ([phases.md](phases.md)): phase planning, the block, then the phase demo.
7. **Human checkpoint.** At every phase demo, product leadership sees what is working and decides whether delivery is on track.

Output: the epic map. Each node is one slice and one demo, labelled with something someone can see, not the technical
work behind it. Edges are dependencies. Audience: tech lead, PM, UX designer.

## Duration is a tunable

The length of a phase's block is `phase.duration_hours` in the product's configuration. The default and range live in [tunables.md](tunables.md) and `portal/src/config/schema.ts` (that table wins). Code must not hard-code a duration; it reads the setting. Spend caps use `phase.budget_usd` and `phase.budget_warn_pct` the same way.

How an on-demand phase is scheduled, planned, demoed and retro'd is in [phases.md](phases.md). This file is the breakdown method that feeds that loop.
