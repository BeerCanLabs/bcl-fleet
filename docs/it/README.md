# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie optional). Each with only the permissions its role
   needs. Separate apps keep author and approver distinct.
2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (`packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
5. **DRAFT add-on.** During fleet setup, answer whether the company uses DRAFT (already adopted, want to adopt, or
   no DRAFT). Already adopted: name the drafting table repository. Want to adopt: setup pulls in the DRAFT
   installation. No DRAFT: the add-on stays off and the DRAFT rule is absent from the Definition of Ready and the
   working agreement. A deployment that already uses DRAFT keeps the architecture check by turning the add-on on
   (`--keep-existing-draft`). See [fleet-installer.md](../fleet-installer.md).
