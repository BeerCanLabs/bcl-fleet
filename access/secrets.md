# Secrets handling

- **Never in code or config.** Not in this repo, not in an instance repo, not in `sdlc.yaml`, not in env files committed anywhere.
- **Factory adopters:** the factory injects secrets at runtime into the gatekeeper, not the agent. Secrets enter the
  factory through its read-only paste-in ingestion service (write-only from the operator's side; nobody can read a
  value back). Agents reference secrets by name.
- **Non-factory adopters:** the standalone adapter loads secrets from the adopter's own secrets manager at runtime,
  using the harness's workload identity (for example an IAM role), never a static key in a file.
- **Agents never see raw credentials.** Skills get a scoped token in memory or have the harness attach it to requests.
- **Rejection rule:** any skill or agent asked to write a secret anywhere text lives returns `secret_rejected`.
