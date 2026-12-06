# Security

- No secrets in this repo: no keys, tokens, app private keys, passwords, connection strings, or real installation ids.
- Report a leaked secret to the repo owner privately; rotate first, then clean history.
- Every skill and agent built from this repo follows [`process/secrets-rule.md`](process/secrets-rule.md).
- CI runs a secrets scan on every PR (to be added: gitleaks or equivalent). A finding blocks merge.
