# Secrets handling

- **Never in code or config.** Not in this repo, not in an instance repo, not in `sdlc.yaml`, not in env files committed anywhere.
- **Factory adopters:** the factory injects secrets at runtime into the gatekeeper, not the agent. Secrets enter the
  factory through **Keymaster** (the Keymaster credentials API in [BeerCanLabs/agent-factory](https://github.com/BeerCanLabs/agent-factory)):
  operators paste a value in the console Credentials view, or POST it to
  `/api/v1/keymaster/agents/:agentId/credentials/:name` or `/api/v1/keymaster/platform/credentials/:name`.
  That write is write-only from the operator's side — nobody can read a value back. The routes live in
  `packages/control-plane/src/credentials.ts` (DESIGN_AUTHORITY.md §6.11 K5); the library is
  `@beercanlabs/factory-keymaster` (`packages/keymaster`); values are stored through
  `@beercanlabs/factory-secrets-bind` (`packages/secrets-bind`). Agents reference secrets by name.
- **Non-factory adopters:** the standalone adapter loads secrets from the adopter's own secrets manager at runtime,
  using the harness's workload identity (for example an IAM role), never a static key in a file.
- **Agents never see raw credentials.** Skills get a scoped token in memory or have the harness attach it to requests.
- **Rejection rule:** any skill or agent asked to write a secret anywhere text lives returns `secret_rejected`.
