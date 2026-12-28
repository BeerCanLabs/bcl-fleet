# Security

- No secrets in this repo: no keys, tokens, app private keys, passwords, connection strings, or real installation ids.
- Report a leaked secret to the repo owner privately; rotate first, then clean history.
- Every skill and agent built from this repo follows [`process/secrets-rule.md`](process/secrets-rule.md).
- Factory adopters ingest secrets through **Keymaster** in [BeerCanLabs/agent-factory](https://github.com/BeerCanLabs/agent-factory)
  (`packages/control-plane/src/credentials.ts`, `packages/keymaster`). That API is write-only: a value can be pasted in
  and is never read back. Non-factory adopters use their own secrets manager. See [`access/secrets.md`](access/secrets.md).

## What CI checks

The CI build ([`docs/CODEBUILD_CI.md`](docs/CODEBUILD_CI.md), status `test`) fails when any of these fails:

- **Secrets scan** ([`scripts/ci/secret-scan.sh`](scripts/ci/secret-scan.sh)): gitleaks, pinned by version and checksum,
  over every commit reachable from the head under test and over the working tree. Run the same script locally before
  pushing. It uses the gitleaks default rules; an inline allow comment or a config file elsewhere in the tree does not
  change them. An exception is a narrow entry in [`scripts/ci/gitleaks.toml`](scripts/ci/gitleaks.toml), reviewed like code.
- **Dependency audit** ([`scripts/ci/audit.sh`](scripts/ci/audit.sh)): `npm audit` over every committed lockfile; a high
  or critical advisory fails.
- **Code, template and image scans** ([`scripts/ci/scan.sh`](scripts/ci/scan.sh)): common faults in the code, in the cloud
  templates and Dockerfiles, and in the base images, which must be pinned by digest. What they do not cover is in
  [`docs/CODEBUILD_CI.md`](docs/CODEBUILD_CI.md#scans).

A finding blocks merge once the `test` status is required on `main`
([repository settings](docs/CODEBUILD_CI.md#repository-settings-owner)). A scan is a backstop, not permission: a value that
reached a commit is leaked, so rotate it.

## Pull requests from forks

A pull request from a fork by someone without write access to the repository is not built until a collaborator approves
it in a comment. Approving runs that code in CI, so read the change before approving it.
