# IT and deploying team

Not for product teams.

1. **Install the fleet** on the existing factory with one command: point at the factory and sign in as admin.
   See [install.md](install.md). The seven agents register as Flow (Fleet Scrum Master), Archie (Fleet Architect),
   Cody (Fleet Software Engineer), Rev (Fleet Code Reviewer), Tessa (Fleet QA Engineer), Thanos (Fleet CloudOps),
   and Finley (Fleet FinOps).
2. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie optional). Each with only the permissions its role
   needs. Separate apps keep author and approver distinct.
3. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API.
4. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
5. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
