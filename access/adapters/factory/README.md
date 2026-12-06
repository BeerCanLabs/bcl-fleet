# Factory adapter

Maps `TokenBroker` onto the Agent Factory:

- The agent calls GitHub through the factory gatekeeper `github` route with its run token; the gatekeeper injects a
  scoped installation token for the agent's identity. `tokenFor` is therefore satisfied by the factory, and this
  adapter only declares the permissions and repos the skill needs (from the skill's `needs.access`).
- Private keys live in the factory's secret store, ingested through the read-only paste-in service.
- Reference implementation: `BeerCanLabs/agent-factory` (gatekeeper egress, GitHub App install flow). Link to it;
  do not copy factory code into this repo.
