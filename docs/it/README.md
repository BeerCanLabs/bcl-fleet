# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flow, Cody, Rev; Archie and Tessa optional; UX Designer optional and off unless
   `fleet.uxDesigner` is set). Each with only the permissions its role
   needs. The UX Designer app can comment and
   post a verdict; it cannot merge or deploy. Separate apps keep author and approver distinct. Tessa is installed through the Tessa install path in [`installer/`](../../installer/). To create a brand-new product repo, Flow's app also needs
   Administration (write) on the organization. To create and link that product's board and write `sdlc.yaml` as the
   first commit, it also needs Organization projects (write) and Contents (write). The access layer mints an
   installation token from that app; nobody pastes a key into the portal. Cody and Rev still need to be installed on
   the new repo; setup records whether each app can see it.
2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (`packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Fleet installer.** On an existing factory, run `factory fleet install --url <factory>` (see [`installer/README.md`](../../installer/README.md)). Sign in as an admin, confirm the plan, and let the installer apply through the factory API. No cloud credentials and no Terraform.
5. **Portal.** Deploy the Product Portal and point it at the access layer for validation.
   Set `PORTAL_FACTORY_URL` (the factory URL) and `PORTAL_PUBLIC_URL` (the portal's own public URL) so people
   sign in through the factory. The factory must accept the callback `<PORTAL_PUBLIC_URL>/auth/callback`, which
   means `https:`, or `http:` on `127.0.0.1` or `localhost`. Optionally set `PORTAL_FACTORY_CLIENT_ID` to a client
   registered with the factory; otherwise the portal registers itself. Do not set `PORTAL_DEV_TYPED_LOGIN` on a
   deployed portal; it is ignored anyway once `PORTAL_FACTORY_URL` is set. See [portal-sign-in.md](../portal-sign-in.md).
6. **Fleet admin settings.** A fleet admin answers Flow's fleet configuration questions in the guided chat at `/ui/setup` and saves the company name (the portal
   wordmark), the cloud section (target, region, environment), and the new-product GitHub and board rules.
   Settings hold names and rules only. Never put a key, token or other secret in them. Thanos, the fleet's
   CloudOps agent, provisions the cloud infrastructure a product needs, using cloud credentials and an environment
   where he can create it (possibly per product). See [ga.md](../ga.md). Today no code creates infrastructure.
7. **DRAFT add-on.** During fleet setup, answer whether the company uses DRAFT (already adopted, want to adopt, or
   no DRAFT). Already adopted: name the drafting table repository. Want to adopt: setup pulls in the DRAFT
   installation. No DRAFT: the add-on stays off and the DRAFT rule is absent from the Definition of Ready and the
   working agreement. A deployment that already uses DRAFT keeps the architecture check by turning the add-on on
   (`--keep-existing-draft`). See [fleet-installer.md](../fleet-installer.md).
8. **One-command install (second installer).** `fleet/` also installs the fleet on an existing factory with one command ([install.md](install.md)).
   It registers seven agents: Flow (Fleet Scrum Master), Archie (Fleet Architect), Cody (Fleet Software Engineer),
   Rev (Fleet Code Reviewer), Tessa (Fleet QA Engineer), Thanos (Fleet CloudOps), and Finley (Fleet FinOps).
   This overlaps the installer in step 4; see the integration notes. The GA intent ([ga.md](../ga.md)) is that
   the fleet installs Flow, Archie, Cody, Rev, Tessa and Thanos, and that Chuck Finley is factory house staff for
   budget governance, not a fleet agent the fleet installs. Setup confirms he is available. The code in `fleet/`
   still registers Finley.
