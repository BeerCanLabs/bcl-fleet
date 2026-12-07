# Sprint breakdown

How a PRD or product roadmap becomes a critical path the product trio (tech lead, PM, UX designer) can read at a glance. AI writes the code; humans have to be able to say what is shipping.

## Terminology

| This method | Meaning | Closest industry term |
|---|---|---|
| **Shippable timebox** | A time-boxed unit of minimum shippable, demonstrable work | Shape Up's **bet** |
| **Increment** | What that timebox actually ships and can demo | Scrum increment |
| **System demo** | The human checkpoint between timeboxes | SAFe system demo |

A "sprint" in this fleet is a shippable timebox, not a calendar of sequential team sprints. Optional parallel branches are separate timeboxes, not one shared sprint split across people.

## Pipeline

1. **PRD or roadmap arrives.** The product team brings intent, not a task list.
2. **Archie breaks it into epics.** The team agrees on each epic and on the **client-facing business outcome** that epic delivers. No epic without that outcome.
3. **Each epic becomes user stories**, split into:
   - **Asked-for value** — what the client asked to see.
   - **Prerequisites** — work the client needs but did not ask for (for example, sign-in). These sit on the path explicitly so they are not a surprise.
4. **Stories are sequenced into shippable timeboxes.** Each timebox is the **minimum shippable, demonstrable work** — one increment, one demoable moment. The sequence is **linear by design**.
5. **Optional parallel branches.** Independent work may run in parallel. Each branch gets its **own fleet instantiation**. Branches converge on the shared critical path.
6. **Human checkpoint.** Between timeboxes there is a **system demo**: product leadership sees the increment and decides whether delivery is on track.
7. **Output: a critical-path diagram.** Each node is one timebox and one line saying what someone can see, not the technical work behind it. Edges are dependencies. Audience: tech lead, PM, UX designer.

## Duration is a tunable

The length of a shippable timebox is `sprint.duration_hours` in the product's configuration. The default and range live in [tunables.md](tunables.md) and `portal/src/config/schema.ts` (that table wins). Code must not hard-code a duration; it reads the setting. Spend caps use `sprint.budget_usd` and `sprint.budget_warn_pct` the same way.

How an on-demand timebox is scheduled, planned, demoed and retro'd is in [sprints.md](sprints.md). This file is the breakdown method that feeds that loop.

## Critical path (example)

Short labels, one line per node. Green is demoed, yellow is current, gray is planned. The S1–S5 labels are example data, not a required shape.

```mermaid
flowchart LR
  S1["S1 · Sign in works"] --> S2["S2 · Create first project"]
  S2 --> S3["S3 · Invite a teammate"]
  S2 --> S4["S4 · Dashboard shows status"]
  S3 --> S5["S5 · Client demo: end to end"]
  S4 --> S5
  classDef done fill:#2e7d32,color:#fff,stroke:#1b5e20;
  classDef now fill:#f9a825,color:#000,stroke:#f57f17;
  classDef next fill:#eceff1,color:#000,stroke:#90a4ae;
  class S1 done
  class S2 now
  class S3,S4,S5 next
```

S3 and S4 are a parallel branch: they can run as separate fleet instantiations and join at S5. Every arrow lands on a system demo.
