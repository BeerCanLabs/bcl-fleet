# Onboarding (v1)

Docs are split by audience. **Product teams never see the IT docs.**

| Audience | Docs | Covers |
|---|---|---|
| IT / deploying team | [`it/`](it/) | Creating one GitHub App per agent identity, the secrets manager, the harness, the portal deployment |
| Product teams (PM, tech lead) | [`product-teams/`](product-teams/) | Registering a product, recording the repo, approving the install, reading the green checks |

## v1 flow

1. **IT sets up the fleet once.** One GitHub App for each of the six fleet agents (Flo, Archie, Cody, Rev, Tessa and Thanos), plus one for the
   UX Designer only if `fleet.uxDesigner` is set, private keys in the secrets manager, portal deployed. (IT docs only.) A fleet admin then saves company name, cloud
   defaults, and new-product GitHub and board settings by answering Flo's fleet configuration questions in the guided chat at `/ui/setup` (the old `/ui/admin/settings` address leads there). Those settings hold
   names and rules only, never secrets. DRAFT (the Deployable Reference Architecture Framework Toolkit) is
   required: fleet setup proposes the drafting table `<org>/<company-slug>-drafting-table`, and the admin accepts it
   or names the repo where DRAFT is already installed. See [fleet-installer.md](fleet-installer.md).
   There is one install path ([it/install-path.md](it/install-path.md)): `node fleet/cli.ts <factory>`. It installs
   Flo, Archie, Cody, Rev, Tessa and Thanos, gives each a model from the factory catalog, and confirms
   Chuck Finley is available from the factory house staff. Chuck Finley is factory house staff for budget
   governance, not a fleet agent the fleet installs.
2. **PM registers the product** in the portal's product onboarding (`/ui/setup/product`, "Enable your product
   for the fleet") and names the **tech lead**. The PM does not need to know the repos.
3. **Tech lead signs in**, sees the products they lead, and records the repos. A product can have
   several; the first is its main repo ([github-repo-setup.md](github-repo-setup.md)).
4. **Portal generates an install link** that opens GitHub's install flow for the fleet's agent apps on that repo.
   An organization owner installs each app once, for selected repositories only. After that an admin of a repo adds it to the apps, unless the
   organization turned that off; see "A new repo does not need an organization owner" in [it/README.md](it/README.md). The portal
   shows one link and one status per app, or does it with one GitHub authorization ([github-repo-setup.md](github-repo-setup.md)).
5. **Portal validates access** and shows a **green check per agent identity**. For each app it checks that the app's
   installation covers the repo, then mints a minimal scoped token (metadata read on that repo only) through
   `access/` and makes one read call. The portal never stores a secret or a token: validation runs through the
   access layer, which reads keys from the secrets manager in memory and discards the token.
6. **Later: Jira** uses the same pattern (register, link, owner approves, validate per identity, green checks).

## Portal states per identity

`not-installed` -> `install-pending` -> `installed` -> `validated` (green) | `failed: <reason>`


## Brand-new repo

A product needs a GitHub repository before the tech lead can record it in the portal (step 3). Two paths:

- **Path A (works now).** IT or the tech lead creates the repo outside the portal, then the tech lead links it in the portal as usual.
- **Path B.** Save stores the product and starts a Flo run with the signed-in person's authorization. For a brand-new product that run creates the repo in the org through the access layer, creates a linked Projects board, writes `sdlc.yaml` as the first commit, and records whether the Cody and Rev apps can see the repo. The portal does not create repos or boards, and it never takes a pasted key. Flo's GitHub App needs Administration (write) on the org, Organization projects (write), and Contents (write). The product record shows Flo's progress and result, or a plain failure. Tracked in [#5](https://github.com/BeerCanLabs/bcl-fleet/issues/5), [#27](https://github.com/BeerCanLabs/bcl-fleet/issues/27) and [#29](https://github.com/BeerCanLabs/bcl-fleet/issues/29).
  Before a brand-new product is planned, the fleet admin settings must include company name, cloud target, region
  and environment, and the new-product GitHub and board rules. If one is missing, setup names that setting instead
  of failing silently. The new-product plan uses the saved values.
