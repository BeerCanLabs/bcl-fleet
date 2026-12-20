# Grooming: PRD proposals, role views, and recorded decisions

How a product team hands Archie a PRD, how Archie proposes epics and an epic map, and how a product, design, or
engineering member reviews a grooming item.

The portable skills are [`skills/archie-groom`](../skills/archie-groom/) (PRD to proposed epics) and
[`skills/sdlc-trio`](../skills/sdlc-trio/) (role views and recorded decisions). The reference implementation is
`portal/src/grooming/`.

## Archie proposes epics from a PRD

A product team hands over a PRD ([templates/prd.md](templates/prd.md)). Archie proposes epics and an epic map and
sends that packet to the team for approval.

1. Each outcome in the PRD becomes one epic with a client-facing business outcome. No epic without that outcome.
2. If the work needs 2 or more epics for one coherent outcome, Archie names an Initiative above them. The Initiative
   is informational. If the PRD fits in 1 epic, there is no Initiative ([epic-map.md](epic-map.md#initiative)).
3. Each capability becomes a story and a slice. Phases fall out of the dependencies
   ([phase-breakdown.md](phase-breakdown.md)).
4. Archie writes the epic map data file, then runs the validator and renderer. The generated picture and table are
   what the team reads.
5. The packet status is `proposed`. It is sent to product, design, and engineering. Each proposed epic and epic map
   is shown through the role views below.
6. Archie never marks a proposal approved, never applies `epic-map:approved`, and never treats a proposed story as
   Ready. Counting approvals, the gate that only approved epics move on, and Ready rules are later slices.

```bash
node portal/src/grooming/cli.ts propose process/templates/examples/prd.example.md --role product
```

## Roles

| Role | Also called | Decides |
|---|---|---|
| **product** | PM, product owner | Whether the outcome, scope, and acceptance criteria are the right work |
| **design** | UX designer | Whether the user-facing change is right, or that there is none |
| **engineering** | tech lead | Whether the approach, dependencies, tests, and security impact are sound |

A person who holds no role, or more than one, is asked which role they are acting in. The skill never records a
decision for a role the person does not hold.

`product.approval_rule` (owned by the approve slice) names the roles whose approval counts. This slice reads that
list when it is present and otherwise uses the three roles above. It does not count approvals.

## What each role sees

Opening a grooming item as a role shows the information that role needs to decide, and a one-line statement of the
decision in front of them.

- **product:** outcome or goal, success measure, scope in and out, acceptance criteria. Engineering detail is
  summarized in one or two lines.
- **design:** user-facing parts: screens, flows, copy, states, accessibility. If the item has no user-facing change,
  the view says so and offers `na`.
- **engineering:** architecture, dependencies, test plan, security and authorization, size, and how each criterion
  is verified.

Anyone can ask for more detail. The default view stays short.

## Recording a decision
<!-- rule-owner: dale -->

Approving is a human act. The skill never posts an approval, `na`, or `changes` on its own judgment.

1. It shows the item in the person's role view.
2. It reads back the decision it would record: item, role, and `approve`, `na`, or `changes`.
3. It waits for the person to say, in this session, that they want that decision recorded. A general "looks good"
   is not enough unless they then confirm the recorded decision.
4. It re-reads the item, stamps the current version ([approval-comment.md](approval-comment.md)), and posts the
   comment as that person.

If the session ends with no explicit instruction, no approval comment is posted. If the item changed since it was
shown, the skill shows the change and asks again. The skill never applies labels or changes statuses.
