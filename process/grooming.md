# Grooming: role views and recorded decisions

How a product, design, or engineering member reviews a grooming item. Archie proposing epics from a PRD is a later
slice; this file covers opening an existing item and recording a decision.

The portable skill is [`skills/sdlc-trio`](../skills/sdlc-trio/). The reference implementation is
`portal/src/grooming/`.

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
