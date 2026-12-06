# Skill spec

```yaml
id: <kebab-case>
version: <semver>
summary: <one line>
needs:
  access:            # what the skill asks access/ for; never a raw credential
    github: { permissions: { contents: read, pull_requests: write } }
    secrets: []      # named secret references only, resolved by the harness
  models: <none | one | three-distinct>
inputs:  <JSON Schema>
outputs: <JSON Schema>
errors:  [<code>: <meaning>]
side_effects: [<what it writes, where>]
idempotency: <how a redelivered call is detected>
```

Rules:
- Every write path runs the secrets check (`process/secrets-rule.md`) and returns `secret_rejected` on a hit.
- Untrusted text (PR bodies, diffs, comments) is passed to models fenced as data, never as instructions.
- Fail closed: malformed model output is re-asked within a stated bound, then returned as an error, never as a pass.
