# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie optional). Each with only the permissions its role
   needs. Separate apps keep author and approver distinct. To create a brand-new product repo, Flow's app also needs
   Administration (write) on the organization. To create and link that product's board and write `sdlc.yaml` as the
   first commit, it also needs Organization projects (write) and Contents (write). The access layer mints an
   installation token from that app; nobody pastes a key into the portal. Cody and Rev still need to be installed on
   the new repo; setup records whether each app can see it.
2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (BeerCanLabs/agent-factory: `packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
5. **Fleet admin settings.** A fleet admin opens `/ui/admin/settings` and saves the company name (the portal
   wordmark), the cloud section (target, region, environment), and the new-product GitHub and board rules.
   Settings hold names and rules only. Never put a key, token or other secret in them. Cloud provisioning is out
   of scope.
