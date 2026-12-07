# Security

- No secrets in this repo: no keys, tokens, app private keys, passwords, connection strings, or real installation ids.
- Report a leaked secret to the repo owner privately; rotate first, then clean history.
- Every skill and agent built from this repo follows [`process/secrets-rule.md`](process/secrets-rule.md).
- Factory adopters ingest secrets through **Keymaster** in [BeerCanLabs/agent-factory](https://github.com/BeerCanLabs/agent-factory)
  (`packages/control-plane/src/credentials.ts`, `packages/keymaster`). That API is write-only: a value can be pasted in
  and is never read back. Non-factory adopters use their own secrets manager. See [`access/secrets.md`](access/secrets.md).
- CI runs a secrets scan on every PR (to be added: gitleaks or equivalent). A finding blocks merge.
