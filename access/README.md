# access/

How the fleet gets GitHub access and secrets, behind one interface, without ever holding a long-lived credential.

## Interface

```
token_for(identity, repos, permissions) -> { token, expires_at, repos, permissions }
token_for_org(identity, org, permissions) -> { token, expires_at, org, permissions }
create_org_repo(identity, { org, name, visibility }) -> { fullName, htmlUrl, defaultBranch, nodeId }
create_linked_board(identity, { org, repo, title, columns }) -> { board, url, number }
write_first_commit(identity, { repo, path, content }) -> { sha, branch }
can_see_repo(identity, repo) -> { canSee }
```

- `identity`: the fleet role identity (`flow`, `archie`, `cody`, `rev`, `tessa`, `thanos`, and `uxDesigner` only if `fleet.uxDesigner` is set), mapped by the instance to a GitHub App.
- `repos`: repo names for **this** call; must be claimed by a registered product (portal), otherwise `repo_not_registered`.
  A token request names the repos the current event needs. It does not list the fleet.
- `permissions`: the minimum the call needs (for example `{contents: write, pull_requests: write}`). The standalone
  broker refuses (`permission_exceeds_grant`) more than the role's ceiling (`ROLE_CEILINGS` in
  [standalone-broker.ts](standalone-broker.ts)); an instance that gives an app other permissions sets
  `maxPermissions` on that app. An identity with no ceiling gets no token until one is set.
- Returns a short-lived **installation access token** scoped to exactly those repos and permissions (GitHub:
  `POST /app/installations/{id}/access_tokens` with `repositories` and `permissions`; about 1 hour).
- Creating a brand-new product repo uses `token_for_org`: the repo does not exist yet, so the token is
  installation-wide for that org with `administration: write`. That is the only token that may have it: `token_for` refuses it
  for every role, and the token is ended as soon as the repo is made. The portal and agents never paste a key.
- Creating and linking that product's board uses `token_for_org` with `organization_projects: write`.
- Writing `sdlc.yaml` as the first commit uses `token_for` with `contents: write` after the product claims the repo.
- Checking whether Cody and Rev can see the repo uses each app's JWT against `GET /repos/{repo}/installation`.
  The check records yes or no; it never stores a token.
- The app's private key is read only from a secret store, used to sign a short JWT in memory, and never written,
  logged or returned.

Types: [interface.ts](interface.ts).

Repo settings are read for the repo named on the event (`RepoSettingsReader.settingsForRepo`). Lookup is by that
repo's product record. Agents do not receive a fleet-wide config blob, and registering a new repo does not
require redeploying them. See [process/scale.md](../process/scale.md).

## Adapters

| Adapter | Used when | Where the private key lives | Who calls GitHub |
|---|---|---|---|
| [factory](adapters/factory/) | Running on the Agent Factory | Factory secret store, injected at runtime | Factory gatekeeper (agent sends its run token; the gatekeeper adds the GitHub token) |
| [standalone](adapters/standalone/) | Any other harness | The adopter's own secrets manager (AWS Secrets Manager, GCP Secret Manager, Vault, 1Password) | The adapter mints the token and the skill calls GitHub with it |

## Secrets rules

See [secrets.md](secrets.md) and `process/secrets-rule.md`.

## Known limits (verify against GitHub docs before building)

- One installation per org: a multi-org product needs one token per org.
- All actions show as `<app>[bot]`; use separate apps per role so the author and the approver differ.
- Rate limits are per installation.
