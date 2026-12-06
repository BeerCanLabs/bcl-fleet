# Secrets scanning

**Rule:** Any file added or modified in this repo is scanned for secrets before merge. A finding blocks merge.

## What counts as a secret

See `process/secrets-rule.md`: tokens, API keys, private keys, passwords, session cookies, connection strings with credentials, signed URLs, OAuth codes, installation tokens.

## Scanning tools

- **Primary:** gitleaks (open source, detects common patterns and GitHub token signatures).
- **Secondary:** any SAST tool configured for the repository or CI pipeline.
- **Manual:** code review must flag anything that looks secret-shaped and is not obvious redaction or test data.

## Scan triggers

1. **On every PR:** CI runs the scan; a finding blocks merge (checked by the merge gate).
2. **On main:** a full history scan runs weekly or on demand; findings are reported and cleaned.
3. **Post-incident:** if a secret leaks, a full scan confirms scope before rotation and cleanup.

## False positives

If a secret scan flags something that is not a secret (for example a fake token in a test fixture), mark it with an inline redaction comment:

```
// NOT A SECRET: test fixture token
const fakeToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
```

The scanner configuration should recognize this pattern and suppress the alert.

## If a secret leaks

1. **Stop.** Do not commit more code or push.
2. **Report.** Alert the repo owner and security contact.
3. **Identify.** Use the scan tool to find all copies in history and branches.
4. **Rotate.** Invalidate the secret immediately (revoke token, regenerate key, reset password).
5. **Clean.** Use `git filter-repo` or equivalent to remove the secret from all commits and branches.
6. **Force-push.** Update all branches; notify all developers to fetch and rebase.
7. **Document.** Incident report and audit trail.

## In-repo test fixtures and redaction

Test fixtures may include fake/redacted secrets if they look enough like the real thing for the code to parse them:

```json
{
  "token": "ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  "api_key": "sk_test_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
}
```

Mark them:
```json
// TEST FIXTURE: redacted secret placeholders, not real credentials
```

A real secret is never acceptable, even as a test fixture.
