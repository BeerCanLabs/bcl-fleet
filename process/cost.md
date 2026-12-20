<!-- rule-owner: agent -->
# Optional cost module

Cost estimation and budget approval are an optional module. The fleet works the same with the module switched off.
An adopting company can run the whole fleet without it.

## Module off

- No FinOps steps.
- A product activates and starts work with no billing check.
- Finished runs are not charged.

## Module on

Each product bills against a cost center. Finished-run costs are charged to that product's cost center.

### Billing approval

A product activates and starts work only with **approved billing on its cost center**. Billing approval is for the
same cost center that later receives the product's charges.

1. The product records a cost center (and, when known, the cost-center owner).
2. The product team approves billing on that cost center. If the product owner is also the cost-center owner,
   recording the cost center records the approval automatically.
3. Activation is refused until that billing is approved.
4. Starting work is refused when billing is missing or withdrawn. The refusal is reported on the product.
5. After a run finishes, its cost is charged to the product's cost center. The team then approves that cost.

Estimates on a PRD or a phase ticket are a later slice and are not part of this rule yet.
