# docs/

- [reuse-audit.md](reuse-audit.md): what moves over from `agentic-sdlc`, by layer.
- [rev-flip.md](rev-flip.md): jurors review the diff directly; Rev synthesizes.
- [layering.md](layering.md): product vs instance vs harness vs adopter.
- [onboarding.md](onboarding.md): v1 onboarding flow; [it/](it/) for IT, [product-teams/](product-teams/) for product teams.
- Cost charges: with the optional `cost` module listed, a finished run's cost is charged to the product's `costCenter`. See `portal/src/cost/charges.ts`.
- Billing approval: with the module on, a product activates and starts work only with approved billing on that same cost center, and the team approves the landed costs. See `process/cost.md` and `portal/src/cost/billing.ts`. Estimates are a later slice.
