# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie optional). Each with only the permissions its role
   needs. Separate apps keep author and approver distinct. To create a brand-new product repo, Flow's app also needs
   Administration (write) on the organization. The access layer mints an installation token from that app; nobody
   pastes a key into the portal.
2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (BeerCanLabs/agent-factory: `packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
