# Sprint breakdown

How a PRD or product roadmap becomes a slice map the product trio (tech lead, PM, UX designer) can read at a glance. AI writes the code; humans have to be able to see what can be demonstrated at every checkpoint.

## Terminology

| This method | Meaning | Closest industry term |
|---|---|---|
| **Slice** | A grouping of one or more stories in an epic needed to deliver a piece of work that can be demonstrated to the product team (a **demonstrable moment**) | Vertical slice / Scrum increment |
| **Shippable timebox (sprint)** | An on-demand timebox (`sprint.duration_hours`) in which one or more unblocked slices are built | Shape Up's **bet** |
| **Sprint review (demo)** | The human checkpoint at the end of a sprint where every slice finished in that sprint is demonstrated to the product team for course correction | Scrum sprint review / SAFe system demo |

A "sprint" in this fleet is an on-demand shippable timebox scheduled by the PO ([sprints.md](sprints.md)), not a recurring calendar slot. Multiple unblocked slices may run in the same sprint as long as they fit `sprint.duration_hours` and `sprint.budget_usd`, and independent slices can also run in parallel branches with separate fleet instantiations.

## Pipeline

1. **PRD or roadmap arrives.** The product team brings intent, not a task list.
2. **Archie breaks it into epics.** The team agrees on each epic, its **client-facing business outcome**, and its observable **success measure**. No epic without that outcome.
3. **Each epic becomes user stories with dependencies**, split into:
   - **Asked-for value** — what the client asked to see.
   - **Prerequisites** — work the client needs but did not ask for (for example, an API endpoint or sign-in). Story dependencies are named explicitly (for example, `A` and `C` can be built in parallel, while `B` cannot finish until `A` is Done).
4. **Archie identifies demonstrable moments and groups stories into slices** ([skills/epic-map/](../skills/epic-map/)).
   - Every story in the epic belongs to **exactly one** slice.
   - Prerequisites that are not demonstrable on their own are grouped into the slice with the story or stories that first make them observable to the product team.
   - Each slice states one observable **demonstrable moment** — what the product team will actually see at sprint review so they can course-correct before remaining slices run.
5. **Slice dependencies follow from story dependencies.**
   - Intra-slice dependencies order work inside a slice and do not create a self-dependency on the slice.
   - Whenever a story in Slice `Y` has a non-stubbed dependency on a story in Slice `X` (`X != Y`), Slice `Y` depends on Slice `X`. Cycles in stories or slices are invalid and must be re-cut.
6. **Sizing in minimum sprints (never wall-clock).**
   - An epic is **never a promise of calendar or wall-clock time** because sprints are scheduled on demand by the PO.
   - Instead, Archie sizes an epic in **minimum sprints** (for example, *"a 2-sprint epic"* or *"a 3-sprint epic"*) from the dependency waves of its slice graph: the longest chain of dependent slices.
   - Parallel slices with no unmet dependencies can share a sprint; dependent slices require at least one later sprint.
7. **Multi-slice sprints and sprint review.**
   - Multiple slices may be worked on in the **same sprint** as long as no slice enters a sprint with a slice dependency that has not yet been delivered (and the stories fit `sprint.duration_hours` and `sprint.budget_usd`).
   - At the **sprint review**, the team demonstrates **every slice finished during that sprint** to the product team, giving them an opportunity to course-correct before downstream slices start.
8. **Epic completion.** A slice is delivered when **all** of its stories are Done. When **all** stories in an epic are Done, the epic is delivered.
9. **Output: an Epic visual map.** Rendered on the epic issue ([templates/epic.md](templates/epic.md)) as a Mermaid `flowchart LR` slice DAG plus a slice demo table showing what can be demoed throughout the work. Audience: tech lead, PM, UX designer.

## Duration is a tunable

The length of a shippable timebox is `sprint.duration_hours` in the product's configuration. The default and range live in [tunables.md](tunables.md) and `portal/src/config/schema.ts` (that table wins). Code must not hard-code a duration; it reads the setting. Spend caps use `sprint.budget_usd` and `sprint.budget_warn_pct` the same way.

How an on-demand timebox is scheduled, planned, demoed and retro'd is in [sprints.md](sprints.md). This file is the breakdown method that feeds that loop.

## Epic slice map (example)

Short labels per slice, grouped into sprint waves by dependency chain. Green (`done`) is delivered, amber (`now`) is in progress, blue (`ready`) has all dependencies delivered and can enter the next sprint together, and gray (`next`) is waiting on upstream slices. The `S1`–`S4` labels below are example data for a 3-sprint epic where `S1` is already delivered, so `S3` and `S2` are both ready for the next sprint:

```mermaid
flowchart LR
  slice_S1["S1 · Wave 1<br/>Sign in & profile<br/>stories: #11, #12 (4h)"] --> slice_S2["S2 · Wave 2<br/>Create project<br/>stories: #13 (3h)"]
  slice_S3["S3 · Wave 1<br/>Status dashboard<br/>stories: #14 (3h)"] --> slice_S4["S4 · Wave 3<br/>End-to-end client demo<br/>stories: #15, #16 (4h)"]
  slice_S2 --> slice_S4
  classDef done fill:#2e7d32,color:#fff,stroke:#1b5e20;
  classDef now fill:#f9a825,color:#000,stroke:#f57f17;
  classDef ready fill:#1565c0,color:#fff,stroke:#0d47a1;
  classDef next fill:#eceff1,color:#000,stroke:#90a4ae;
  class slice_S1 done
  class slice_S2,slice_S3 ready
  class slice_S4 next
```

- **Epic size:** 3-sprint epic (`S1 -> S2 -> S4`), 2 sprints remaining after `S1`.
- **Ready for the next sprint:** `S2` (unblocked because `S1` is Done) and `S3` (Wave 1, no upstream dependencies) can both run in the same sprint and both be demonstrated at that sprint's review.
