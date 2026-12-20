# harness/

The swappable agent loop. A harness delivers events to agents, runs skills, and carries agent messages and status.
The fleet depends only on the contract in [contract.md](contract.md) and the schemas in [schemas/](schemas/),
including [`qa-result`](schemas/qa-result.schema.json) (pass/fail per acceptance criterion with evidence).

- **Reference implementation:** the BeerCanLabs Agent Factory (`BeerCanLabs/agent-factory`). This repo links to it
  and never copies its code.
- **Other harnesses:** anything that can deliver the events, run the skills, and honor the access and secrets rules,
  for example Claude Desktop with MCP tools, a CI runner, or another company's agent platform.
