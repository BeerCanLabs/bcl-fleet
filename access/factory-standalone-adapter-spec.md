# GitHub App access: factory vs. standalone adapters

Both adapters implement the `TokenBroker` interface (`access/interface.ts`) without exposing private keys to agents or skills. The choice is made by the harness, not by the fleet.

## Factory adapter

**When:** The harness is the BeerCanLabs Agent Factory or compatible.

**How it works:**
1. The agent calls a skill that needs GitHub access (for example `review/juror-review`).
2. The skill declares `needs.access.github` with required permissions.
3. The factory gatekeeper intercepts the GitHub call, injects a scoped installation token for the agent's identity, and forwards the request.
4. The gatekeeper holds the app private keys; the agent never sees them.
5. `TokenBroker.tokenFor()` is satisfied by the factory infrastructure; the adapter registers the skill's declared permissions and repos.

**Configuration (in the adopter's instance, not here):**
- App ID per identity (flow, cody, rev).
- Installation ID per org.
- Private keys: factory secret store (paste-in ingestion service).

**Reference:** `BeerCanLabs/agent-factory` gatekeeper implementation and GitHub App install flow.

## Standalone adapter

**When:** The harness is not the factory (for example CI runner, another company's platform, Claude Desktop with MCP).

**How it works:**
1. The agent calls a skill that needs GitHub access.
2. The standalone adapter reads the app private key from the adopter's secrets manager (AWS Secrets Manager, GCP Secret Manager, Vault, 1Password, etc.) using the harness's workload identity (IAM role, service account, etc.).
3. The adapter signs a JWT (issuer = app id, lifetime < 10 minutes) in memory.
4. The adapter exchanges the JWT for an installation token scoped to the requested repos and permissions.
5. The token is cached in memory only (not on disk or in logs) until shortly before expiry.
6. The skill uses the token; it is never logged, sent to a model, or written to storage.
7. If a repo is not registered (via portal), the adapter returns `repo_not_registered` and refuses the token.

**Configuration (in the adopter's instance, not here):**
- App IDs per identity.
- Installation IDs per org.
- Secret names (for example `"bcl-fleet/cody-app-private-key"`).
- Secrets manager endpoint and credentials: injected by the harness using workload identity, never in config files.

**Lifetime and caching:**
- JWT: < 10 minutes (GitHub limit).
- Installation token: ~1 hour (GitHub limit).
- In-memory cache: cleared before expiry, never written to disk or logs.

**Error handling:**
- `repo_not_registered`: product registry check failed; refuse the token.
- `installation_not_found`: org has no installation; refuse and log the org.
- `secret_store_unavailable`: secrets manager is down; fail closed (return error, not a partial token).
- `permission_exceeds_grant`: the app installation does not have the requested permission; refuse (GitHub will also reject on the API call).

## Secrets rules (both adapters)

See `access/secrets.md` and `process/secrets-rule.md`:
- Private keys: never in this repo, never in instance repos as values, never in env files, never committed.
- Tokens: never logged, never sent to a model, never written to storage, never returned to the agent (factory injects; standalone passes only to the GitHub API call).
- If a secret leaks: stop, report location (not value), rotate, clean history.

## Instance-specific configuration

Both adapters read instance-specific config (app IDs, secret names, installation IDs) from the adopter's repo, not from this repo:

```yaml
# Example: in submind-aws config/sdlc-fleet/github-access.yaml (BCL instance)
adapterType: factory | standalone
identities:
  flow:
    appId: 123456
    installation_id: 789012
    # factory: secrets in factory store; name implicit
    # standalone: secretName: bcl-fleet/flow-app-private-key
  cody:
    appId: 234567
    installation_id: 789012
  rev:
    appId: 345678
    installation_id: 789012
```

No secret values, app private keys, or tokens appear in any config file or this repo.
