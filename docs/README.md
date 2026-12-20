# docs/

- [reuse-audit.md](reuse-audit.md): what moves over from `agentic-sdlc`, by layer.
- [rev-flip.md](rev-flip.md): jurors review the diff directly; Rev synthesizes.
- [layering.md](layering.md): product vs instance vs harness vs adopter.
- Optional packages live in [`modules/`](../modules/); the cost module is listed in fleet configuration when an adopter wants cost center, biller, and FinOps. The FinOps engine, skill, agent registration and name setting live in that module.
- [onboarding.md](onboarding.md): v1 onboarding flow; [it/](it/) for IT, [product-teams/](product-teams/) for product teams.
- Cost charges, billing approval and Finley estimates live in [`modules/cost/`](../modules/cost/). With the module off, a product run shows none of those steps. See [`process/cost.md`](../process/cost.md).
