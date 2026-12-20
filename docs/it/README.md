# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie optional; UX Designer optional and off unless
   `fleet.uxDesigner` is set). Each with only the permissions its role needs. The UX Designer app can comment and
   post a verdict; it cannot merge or deploy. Separate apps keep author and approver distinct.
2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (BeerCanLabs/agent-factory: `packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
