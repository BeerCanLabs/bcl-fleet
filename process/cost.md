<!-- rule-owner: agent -->
<!-- rule-for: flow -->
# Optional cost module

Cost estimation and budget approval are an optional module. The fleet works the same with the module switched off.
An adopting company can run the whole fleet without it.

FinOps (the engine, skill, agent registration and name setting), charges, billing approval and estimates live only
in the cost module. Core does not import that package. The fleet loads it only when configuration lists `cost`.

## Module off

- No FinOps agent, skill or estimate step.
- The registration form and product record have no cost center, cost-center owner or biller.
- A product activates and starts work with no billing check.
- Finished runs are not charged. What they cost is still recorded, because the phase and round budgets
  ([tunables.md](tunables.md)) are counted from it and do not need this module.
- Estimate, billing-approval and charge routes are absent. The rest of the run matches a fleet that never listed the module.

## Module on

Billing approvals, cost approvals, estimates and charges are kept in the portal's data folder, so a restart keeps them.

Each product bills against a cost center. Finished-run costs are charged to that product's cost center.
The FinOps agent appears on the fleet. Cost steps appear: estimate, billing approval, and charge.

### Billing approval
<!-- rule-owner: dale -->

A product activates and starts work only with **approved billing on its cost center**. Billing approval is for the
same cost center that later receives the product's charges.

1. The product records a cost center (and, when known, the cost-center owner).
2. The product team approves billing on that cost center. If the product owner is also the cost-center owner,
   recording the cost center records the approval automatically.
3. Activation is refused until that billing is approved.
4. Starting work is refused when billing is missing or withdrawn. The refusal is reported on the product.
5. After a run finishes, its cost is charged to the product's cost center. The team then approves that cost.

### Estimates

Finley estimates a plan from live factory configuration and the factory model list. There is no hard-coded
default model table and no hard-coded price table.

1. Ask Finley for an estimate.
2. Each role's model is that agent's live factory configuration. The estimate names that source, and names the
   ledger sighting when the factory ledger has one.
3. Prices come from the factory model list, the same catalog the ledger bills from. The estimate names that source.
4. Jurors are priced as the models Rev actually picks jurors from. A live estimate counts each review round twice:
   reviewers, then as many new voters ([../docs/rev-flip.md](../docs/rev-flip.md)).
5. A subscription model priced at $0 counts as $0.
6. If a model has no price in the factory model list, the estimate fails and names the model. It does not guess
   or fall back to a default price.
7. Changing an agent's configured model changes the estimate.
8. The latest estimate feeds the cost approval the team signs off.
