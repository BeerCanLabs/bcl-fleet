<!-- rule-for: flow, archie -->
# Grooming: PRD proposals, role views, recorded decisions, and the approved-epics gate

How a product team hands Archie a PRD, how Archie proposes epics and an epic map, how a product, design, or
engineering member reviews a grooming item, and how only approved epics move on to stories.

The portable skills are [`skills/archie-groom`](../skills/archie-groom/) (PRD to proposed epics, then stories after
approval) and [`skills/sdlc-trio`](../skills/sdlc-trio/) (role views and recorded decisions). The reference
implementation is `portal/src/grooming/`.

## Archie proposes epics from a PRD
<!-- rule-for: archie -->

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
   Ready. Whether an approval counts is [approval.md](approval.md). Only approved epics move on (below). Ready
   checks are [definition-of-ready.md](definition-of-ready.md).

```bash
node portal/src/grooming/cli.ts propose process/templates/examples/prd.example.md --role product
```

## Roles
<!-- rule-for: archie -->

| Role | Also called | Decides |
|---|---|---|
| **product** | PM, product owner | Whether the outcome, scope, and acceptance criteria are the right work |
| **design** | UX designer | Whether the user-facing change is right, or that there is none |
| **engineering** | tech lead | Whether the approach, dependencies, tests, and security impact are sound |

A person who holds no role, or more than one, is asked which role they are acting in. The skill never records a
decision for a role the person does not hold.

`product.approval_rule` names the roles whose approval counts ([approval.md](approval.md),
[tunables.md](tunables.md)). The default is `product_owner`. Role views still use product, design, and engineering.

## What each role sees
<!-- rule-for: archie -->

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

## Only approved epics move on
<!-- rule-owner: dale -->

An epic and its epic map stay `proposed` until the product's approval rule is satisfied. Breakdown into stories
is the next step, and it runs only after that gate.

1. **Refuse an unapproved epic.** Archie (or any harness) that is asked to break an epic into stories checks the
   epic and its epic map. If either lacks a counting approval for its **current version**, the breakdown is
   refused (`epic_unapproved`). Proposed stories on the epic are not Ready and are not written as story drafts.
2. **Whose approval counts.** The same checker as [approval.md](approval.md): the approver is a member of **this
   product's** team, holds the role they approve as, that role is one of `approval_rule.roles`, and the recorded
   version is the item's current version. A member without the required role does not count. An approval of an
   older version does not count. Agents never count as approvers.
3. **Every required role.** The epic and the map each need a counting approval from every role in
   `approval_rule.roles`. With the default rule, the product owner approving the current version is enough.
4. **Then Archie breaks the epic into stories.** After the gate passes, Archie writes one draft story per
   capability, assigned to the matching slice. The stories are drafts: they are not Ready until they pass that
   product's Ready rules.
5. **A change needs re-approval.** If the epic or map version moves, earlier approvals are stale and breakdown
   is refused until the current version is approved again. An intent map that waits for approval does not touch the approved
   one, which counts until then ([definition-of-ready.md](definition-of-ready.md#the-epic-gate)).

```bash
node portal/src/grooming/cli.ts propose process/templates/examples/prd.example.md --product widget-shop --team team.yaml --data .portal-data
node portal/src/grooming/cli.ts breakdown --product widget-shop --epic 1 --data .portal-data   # refused while proposed
node portal/src/grooming/cli.ts approve --product widget-shop --epic 1 --actor pat.po --instruction "record approval" --data .portal-data
node portal/src/grooming/cli.ts breakdown --product widget-shop --epic 1 --data .portal-data
```

## Product teams do not see each other's grooming

Grooming records are stored per product. A member of a second product team cannot see the first team's packet,
approvals, or stories. A read by someone who is not on that product's team fails closed: the grooming is not
found. Agents never count as approvers and are not treated as team members for visibility.
