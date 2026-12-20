# docs/

- [reuse-audit.md](reuse-audit.md): what moves over from `agentic-sdlc`, by layer.
- [rev-flip.md](rev-flip.md): two-pass round — jurors review, Rev merges, new jurors vote, Rev tallies. The same round reviews an epic before the team is asked to approve it.
- [../process/ux-verdict.md](../process/ux-verdict.md): optional UX Designer verdict on pull requests that change a screen. Rev's review stays separate.
- [review-loop.md](review-loop.md): owner questions, contradicting rounds, blocked-story wake.
- [layering.md](layering.md): product vs instance vs harness vs adopter.
- Optional packages live in [`modules/`](../modules/); the cost module is listed in fleet configuration when an adopter wants cost center, biller, and FinOps. The FinOps engine, skill, agent registration and name setting live in that module.
- [onboarding.md](onboarding.md): v1 onboarding flow; [it/](it/) for IT, [product-teams/](product-teams/) for product teams.
- [ga.md](ga.md): GA intent, the GA acceptance test, working rules for reaching GA, and the remaining GA gaps.
- [guided-setup.md](guided-setup.md): the guided setup and configuration flow in the Product Portal chat: each question, its structured answers, and what it saves.
- [../installer/README.md](../installer/README.md): fleet installer for an existing factory (`factory fleet install | upgrade | status`).
- Cost charges: with the optional `cost` module listed, a finished run's cost is charged to the product's `costCenter`. See `portal/src/cost/charges.ts`. Billing approval, activation and team cost approval are in `process/cost.md`.
- [scale.md](scale.md): GitHub-call budget for one story start and one review round at 1 repo and at 300 repos.
- Work happens online: [`process/work-online.md`](../process/work-online.md).
- [../process/frontend.md](../process/frontend.md): Cody's front-end conventions, layer tags, and front-end Done checks.
- [fleet-installer.md](fleet-installer.md): fleet setup, including the DRAFT question and the optional DRAFT add-on.
- [it/install.md](it/install.md): one-command fleet install and the seven fixed display names.
- Billing approval: with the module on, a product activates and starts work only with approved billing on that same cost center, and the team approves the landed costs. See `process/cost.md` and `portal/src/cost/billing.ts`. Estimates are a later slice.
- Cost charges, billing approval and Finley estimates live in [`modules/cost/`](../modules/cost/). With the module off, a product run shows none of those steps. See [`process/cost.md`](../process/cost.md).
