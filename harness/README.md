# harness/

The swappable agent loop. A harness delivers events to agents, runs skills, and carries agent messages and status.
The fleet depends only on the contract in [contract.md](contract.md) and the schemas in [schemas/](schemas/),
including [`qa-result`](schemas/qa-result.schema.json) (pass/fail per acceptance criterion with evidence).

- **Reference implementation:** the BeerCanLabs Agent Factory (`BeerCanLabs/agent-factory`). This repo links to it
  and never copies its code.
- **Other harnesses:** anything that can deliver the events, run the skills, and honor the access and secrets rules,
  for example Claude Desktop with MCP tools, a CI runner, or another company's agent platform.

## Optional modules

A module is an optional package under [`modules/`](../modules/). The deployment lists module names in fleet
configuration (`FLEET_CONFIG` JSON with a `modules` array, or `FLEET_MODULES` as a comma-separated list).
[`modules.ts`](modules.ts) loads only listed packages. With none listed, no module code is imported.

The cost module, when listed, adds `costCenter`, `costCenterOwner` and `biller` to the product record, and contributes the
FinOps agent (engine, skill, registration, name setting, estimates, billing and charges live in the module). Starting the fleet without
that module leaves those fields absent and runs a product with no estimate, billing approval or charge. Core registration lists Flow, Cody and Rev; FinOps arrives only
through [`modules.ts`](modules.ts) `contributedAgents()`.
