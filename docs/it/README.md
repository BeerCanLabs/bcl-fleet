# IT and deploying team

Not for product teams.

1. **GitHub Apps, one per agent identity** (Flo, Archie, Cody, Rev, Tessa and Thanos; UX Designer optional and off unless
   `fleet.uxDesigner` is set). Minimum permissions per agent, including Thanos, are in [install-path.md](install-path.md). Each with only the permissions its role
   needs. The UX Designer app can comment and
   post a verdict; it cannot merge or deploy. Separate apps keep author and approver distinct. To create a brand-new product repo, Flo's app also needs
   Administration (write) on the organization. To create and link that product's board and write `sdlc.yaml` as the
   first commit, it also needs Organization projects (write) and Contents (write). The access layer mints an
   installation token from that app; nobody pastes a key into the portal. An organization owner installs each app once, with
   **Only select repositories** and the repos the fleet works on, never **All repositories**.
   A new repo does not need an owner again ([below](#a-new-repo-does-not-need-an-organization-owner)).

2. **Secrets manager.** Store each app's private key in your secrets manager. The harness reads it at runtime with
   workload identity. Never put a key in a file, config, env file, ticket or chat. On the Agent Factory, use the
   factory's **Keymaster** credentials API (`packages/control-plane/src/credentials.ts`, `packages/keymaster`).
3. **Harness.** Run on the Agent Factory (reference) or another harness that meets `harness/contract.md`.
4. **Fleet installer.** On an existing factory, run the one install command `node fleet/cli.ts <factory>` ([install-path.md](install-path.md)), or `factory fleet install --url <factory>`, which runs the same install (see [`installer/README.md`](../../installer/README.md)). Sign in as an admin, confirm the plan, and let the installer apply through the factory API. No cloud credentials and no Terraform.
5. **Portal.** The fleet install puts the Product Portal on the Agent Factory as an add-on service at `/fleet` on
   the factory's own address (for example `https://factory.example/fleet`); see [ga.md](../ga.md), "What the install
   does, and what guided setup does". The factory runs the Portal image (`portal/Dockerfile`) and sets
   `ADDON_BASE_PATH`, `FACTORY_URL`, `FACTORY_PUBLIC_URL` and `ADDON_DATA_DIR`; the Portal reads them, serves every
   page under `/fleet`, signs people in with the factory's own sign-in, and keeps its data in `ADDON_DATA_DIR`. Nothing
   else needs setting. See [portal-sign-in.md](../portal-sign-in.md), "The Portal as a factory add-on service".
   Run outside the factory (local development), set `PORTAL_FACTORY_URL` (the factory URL) and `PORTAL_PUBLIC_URL`
   (the portal's own public URL) so people sign in through the factory. The factory must accept the callback
   `<PORTAL_PUBLIC_URL>/auth/callback`, which means `https:`, or `http:` on `127.0.0.1` or `localhost`. Optionally set
   `PORTAL_FACTORY_CLIENT_ID` to a client registered with the factory; otherwise the portal registers itself. Do not
   set `PORTAL_DEV_TYPED_LOGIN` on a deployed portal; it is ignored anyway once a factory URL is set.
6. **Fleet admin settings.** A fleet admin answers Flo's fleet configuration questions in the guided chat at `/ui/setup` and saves the company name (the portal
   wordmark), the cloud section (target, region, environment), and the new-product GitHub and board rules.
   Settings hold names and rules only. Never put a key, token or other secret in them. Thanos, the fleet's
   CloudOps agent, provisions the cloud infrastructure a product needs, using cloud credentials and an environment
   where he can create it (possibly per product). See [ga.md](../ga.md). Today no code creates infrastructure.
7. **DRAFT add-on (required).** The fleet uses DRAFT by design, even when the company does not use it yet. During
   fleet setup, answer whether DRAFT is already installed in the company's drafting table (already adopted: name
   the drafting table repository) or not yet (want to adopt: setup pulls in the DRAFT installation). There is no
   "no DRAFT" answer. A deployment that already uses DRAFT keeps the architecture check by turning the add-on on
   (`--keep-existing-draft`). See [fleet-installer.md](../fleet-installer.md).
8. **One install path.** There is one install path ([install-path.md](install-path.md)). It installs six agents:
   Flo (Fleet Scrum Master), Archie (Fleet Architect), Cody (Fleet Software Engineer), Rev (Fleet Code Reviewer),
   Tessa (Fleet QA Engineer) and Thanos (Fleet CloudOps), gives each a model from the factory catalog, and confirms
   Chuck Finley is available from the factory house staff. Chuck Finley is factory house staff for budget governance,
   not a fleet agent the fleet installs.

## Branch protection and CD pipelines

The fleet's aim is to make sure that what gets built matches the intent. It does not gate work from being
realized in a runtime environment. The fleet merges on its own gate (green required checks and a clean review
on the current head), and Thanos deploys only to the product's first runtime environment
(`deploy.environment`). The fleet never pauses a merge or a deploy to wait for a human approval. Promotion
beyond the first runtime environment, and any human-in-the-loop gate in CD, is your company's decision: set it
up deliberately in your branch protection and your runtime CD pipeline. If your pipeline holds a deploy for an
approval, the fleet respects that hold and never bypasses it. See
[the fleet principle](../../process/workflow.md#principle-the-fleet-checks-intent-it-does-not-gate-runtime-environments).

## A new repo does not need an organization owner

An organization owner sets the fleet up once: they install the six apps on the organization, or accept their permissions. After
that, an app that is on selected repos gets each further repo from **an admin of that repo**, not from an owner. That holds
for repos the fleet creates and for repos that are there already.

- The product's page in the portal shows which apps are not on the repo yet, with a link for each
  ([github-repo-setup.md](../github-repo-setup.md)). Once the factory offers it, the person who saves a product does all of it
  with one GitHub authorization, and is the admin of the repo it creates.
- Until then Flo creates a new product's repo, and nobody on the product's team is its admin by that alone. Someone who already
  administers the organization's repos opens the links, or makes a person of the team an admin of the repo.
- **The exception.** When the organization turned off "Allow repository admins to install GitHub Apps for their repositories",
  only an owner can add a repo. The fleet cannot work around that, and does not try to.
- Never put an app on all repositories of the organization: an agent could then change repos that have nothing to do with the fleet.
  The fleet works that way too, so nothing stops, but fleet setup keeps an open step for it with the link to change it
  ([whats-left.md](../whats-left.md)). Choose "Only select repositories" and keep every repo that a product has.

## Who can approve a GitHub App install

Each of the six fleet agents (Flo, Archie, Cody, Rev, Tessa and Thanos) has its own GitHub App, so each app
needs its own install on the organization, once. The UX Designer app is added only if `fleet.uxDesigner` is
set. Chuck Finley is factory house staff and has no fleet app. On a repo in a GitHub organization, GitHub
decides who can approve ([GitHub's installation rules](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)):

- **Organization owners** can install any GitHub App on the organization.
- **Repository admins**, by default, can install an app on the repos they administer, if the app asks for no
  organization permissions and not the "Repository administration" permission. The minimum permissions of
  Archie, Cody, Rev, Tessa and Thanos are repository permissions and none is repository administration, so a
  repository admin can normally install them. Flo's minimum includes Organization
  projects (write) and Administration (write), so a repository admin cannot install Flo's app. An organization member with GitHub App
  manager rights can create it, but only an organization owner can install it (next items).
- **An app an organization owner already installed:** a repository admin can add the repos they administer to
  that installation, whatever permissions the app has.
- **Organization setting:** an organization owner can turn off "Allow repository admins to install GitHub Apps
  for their repositories" ([limiting app installs](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/limiting-oauth-app-and-github-app-access-requests-and-installations)).
  Then repository admins cannot install apps or add their repos, and must request it from an organization owner.
- **Flo's app with organization permissions:** to create a brand-new product repo and its board, Flo's app
  also needs Administration (write) on the organization and Organization projects (write) (step 1 above). Flo creates a brand-new product's repo, board and `sdlc.yaml`
  with the `onboard-product` skill. Because of them, a repository admin cannot install it the first time; an
  organization member with GitHub App manager rights can create it, but only an organization owner can install
  it: the manager sees **Request** instead of Install, and the owner approves the request. GitHub also does not
  let the app's permissions be raised later without an organization owner accepting them, so create Flo's app
  with these permissions from the start ([install-path.md](install-path.md#github-app-for-each-fleet-agent)), and line
  up an organization owner for that one time. After that, a repository admin can add their repo unless the organization turned that off.
  Archie's app lists Organization projects (write) as optional, so the same applies if it is given that.
- **Everyone else:** a member who cannot install an app can send a request, which GitHub emails to the
  organization owner to approve.
