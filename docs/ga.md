# BCL Fleet: GA intent

This page records what "GA" means for the BCL Fleet, in the words of Dale Sackrider on December 20, 2026.
It is the intent the code is built to match. Work on the fleet follows this order:

1. Update the documentation so it reflects the intent (this page).
2. Build the code so it matches the documentation.
3. Deploy the code and test it while it is running.
4. Fix the bugs and the missed expectations found in that testing.
5. Repeat until the fleet is fully GA (or the subscription runs out).

Where today's code disagrees with the intent, the disagreement is written down under
[Remaining GA gaps](#remaining-ga-gaps), with the current state checked in the code on `main`.

## What GA means

**GA means the fleet can be installed on a BCL Agent Factory that runs in either AWS or GCP.**

The **Product Portal** is the interface used to:

- set up and configure the fleet,
- register a product, and
- run work through the fleet for a product.

## Guided setup and configuration

The Product Portal needs guided setup and configuration that uses the robot chat-like interface that is
already built.

Early setup must be **deterministic**. The user is guided to configure what they can without needing an
LLM-backed agent, and the experience should still feel smart. In practice that means:

- The guide asks questions and offers **structured answers**: choices, buttons, lists and picks.
- It does not rely on free-form typed text that then has to be read and interpreted.

Guided setup covers **fleet** setup and configuration as well as product setup. Fleet configuration is not a
separate admin form outside the guided flow.

The questions, their structured answers and what each answer saves are specified in
[guided-setup.md](guided-setup.md).

## What "setup" includes

Setup is complete when all of the following are true:

- **Fleet agents are running.** Flow, Archie, Cody, Rev, Tessa and Thanos are running in the factory and
  have access to LLMs.
- **Chuck Finley is available.** Chuck Finley comes from the factory house staff and handles budget
  governance. He is house staff of the factory, not a fleet agent that the fleet installs.
- **Each fleet agent has GitHub access** through a GitHub App specific to that agent, with the permission
  levels that are correct for that agent's job.
- **Thanos can create cloud infrastructure.** Thanos has cloud credentials and an identified environment
  where he can create cloud infrastructure. That environment could be per product registered in the
  factory. If Thanos cannot generate infrastructure, he cannot do his job.
- **Tessa can test.** Tessa has Playwright skills and whatever infrastructure is needed to set up and run
  testing. That includes browser-based UI tests, and integration tests against real builds that Thanos
  deploys to test environments through CI/CD tools.

### Finley

Dale's December 20 wording, recorded above, is that **Chuck Finley is factory house staff for budget
governance**, and setup confirms he is available. He is not one of the fleet agents the fleet installs.
Where other docs or code list Finley as a fleet agent, this page is the intent they must match.

## GA acceptance test

The fleet is GA when this test passes end to end:

1. Deploy the fleet on an agent factory.
2. Run through setup and configuration.
3. Register a product through the Product Portal.
4. Give a PRD to Archie. Archie turns it into an intent map using the intent map skill.
5. The owner approves the map and tells Flow to go, the same way a human would.
6. Flow uses Cody, Rev, Thanos and Tessa to build and deploy the product.

**The test product must be a database-backed website that the user can use.**

## Working rules for reaching GA

Dale set these rules on the morning of December 20, 2026. They apply until he says otherwise.

- **Do not use the factory agents until further notice.** Build work and reviews, including pull request
  reviews, are done with fresh subagents. The fleet's expectation that a pull request is reviewed by a
  different vendor is ignored for now.
- **All fleet tickets belong only in `BeerCanLabs/bcl-fleet`**, not scattered across older repos.
- **Repeat the cycle**: update the docs, build the code, deploy and test, fix, and repeat until GA.

## Remaining GA gaps

Checked in the code on `main` at `8114aa8` (December 20, 2026, 6:19 PM MST), which includes #124 (GA gap 6: CI/CD job creation, deploy record on the pull request, PostgreSQL sample). Rows 2, 5, 6, 9 and 12 describe #119, #116, #118, #113 and #117, which are merged. The Intent Map core skill and its automatic update are on draft [PR #122](https://github.com/BeerCanLabs/bcl-fleet/pull/122), not on `main` (row 11). Each gap says what GA needs and what the code does today.

| # | Gap | GA intent | Current state on main |
|---|---|---|---|
| 1 | Installers | One install path puts the fleet on a BCL Agent Factory. | **Met in code, not yet run on a deployed factory.** There is one install path ([it/install-path.md](it/install-path.md)): `node fleet/cli.ts <factory-url>`. `factory fleet install`, `upgrade` and `status` in `installer/` run the same install. The separate Tessa install path is retired and changes nothing. |
| 2 | GCP install | The fleet installs on a factory in AWS or GCP. | **Built for GCP in code on the GCP install change ([#107](https://github.com/BeerCanLabs/bcl-fleet/issues/107)), not yet run on a deployed factory.** The one install path finds the factory's cloud (`--cloud gcp` or `--cloud aws`, else `GET /api/v1/models/cloud-providers`, else a local factory installer deployment record), reports it with the secret store behind Keymaster (GCP Secret Manager or AWS Secrets Manager), and checks each fleet agent's GitHub App credential references by the names the factory Keymaster uses (`GITHUB_APP_<AGENT_ID>_ID`, `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY`), reading presence from the Keymaster `credentials` list and, for the GitHub App id and private key, from the factory reporting the agent's GitHub App as configured, because that list holds only declared credentials. It reads Keymaster responses in the shape the factory returns. Secrets are handled by reference only. Tested against a local factory fake only: the GCP test factory `api.gcp.dalesackrider.com` did not answer on December 20, 2026. Still open: no install on a deployed GCP factory, and no check that the six agents there are running with LLM access; Thanos is still given the AWS-only skill `aws-deploy`. See [it/install-path.md](it/install-path.md), "Installing on a factory in GCP or in AWS". |
| 3 | Fleet agents running with access to LLMs | Flow, Archie, Cody, Rev, Tessa and Thanos are running in the factory and have access to LLMs. | **Partly met.** The one install registers all six (Archie, Tessa and Thanos always), gives each a model from the factory catalog (its current approved model, else the factory default, else the first approved model), and says which agent has no model and why when the catalog offers none. It sets up each agent's skills; skill adoption can wait on a factory approval. Intended: `factory fleet status` (without `--verify`) reports each of the six agents' state exactly as the factory's agent list (`GET /api/v1/registry/agents`) reports it (for example `SLEEPING`, `PAUSED`, `ERROR`), and whether each has an approved catalog model, without waking any agent; it exits 3 when any of the six is missing, in a state that stops it running, retired, or without an approved model. `factory fleet status --verify` wakes the agents and stays separate. See [it/install-path.md](it/install-path.md), "Fleet status". Today on `main`: status shows whether each agent is present and its model, but not its state, so nothing yet confirms that all six are running without waking them. Checked against a local factory fake only. |
| 4 | GitHub Apps per agent | Each fleet agent has its own GitHub App, with the permission levels correct for its job. | **Partly met.** The installer plans a separate GitHub App and Keymaster secret references for each of the six, now including Thanos. Minimum permissions are defined for all six, including Thanos (`portal/src/github/identities.ts`, [it/install-path.md](it/install-path.md)), and the portal's per-repo check covers all six. Creating each app is still a human step. |
| 5 | Thanos infrastructure creation | Thanos has cloud credentials and an identified environment, possibly per product, where he can create cloud infrastructure. | **Partly met, not run on a real cloud.** On `main` since [PR #116](https://github.com/BeerCanLabs/bcl-fleet/pull/116), `thanos/` records a per-product environment (cloud, account, region, environment name, credential reference, never a secret value), checks the credential against the cloud, and plans, creates and destroys a database-backed website stack: CloudFormation on AWS (VPC, private RDS PostgreSQL, Secrets Manager, ECR, ECS Fargate) and Terraform on GCP (Cloud SQL PostgreSQL, Secret Manager, Artifact Registry, Cloud Run). `apply`, `deploy` and `destroy` on a real cloud refuse without `--allow-real-cloud`. Proven on a local cloud fake only; the GCP Terraform passed `terraform plan` against a real project without creating anything, and the AWS credentials on the build machine do not work. Guided setup in the portal chat asks a fleet admin, after a product is saved, for that product's environment (cloud AWS or GCP, account or project, region, environment name) and Thanos's credential reference with buttons and labelled name fields, and writes the same environment record; the portal readiness list shows Thanos from `thanos readiness` for each registered product, never Ready unless checked. Still open: no real apply on AWS or GCP; `keymaster:` references cannot be resolved by the commands; the portal has not run this on a deployed factory. Design: [thanos-environments.md](thanos-environments.md), [guided-setup.md](guided-setup.md). |
| 6 | Tessa testing skills and infrastructure | Tessa has Playwright skills and whatever infrastructure is needed to set up and run testing, including browser UI tests and integration tests against real builds that Thanos deploys to test environments through CI/CD. | **Partly met.** On `main` since [PR #116](https://github.com/BeerCanLabs/bcl-fleet/pull/116), Tessa's Playwright QA skills exist (`skills/qa`, `skills/qa-browser`, `skills/qa-load`). `node qa/src/setup.ts` installs Playwright Chromium and checks it launches. `node qa/src/environment-cli.ts` reads the deployment record Thanos wrote, fails every criterion when no environment or deploy is recorded, the last deploy failed, the recorded or running commit is not the pull request head, or the URL does not answer, and otherwise runs the story's browser checks plus a database integration check (health reports the database reachable; a note added through the UI survives a reload and is read back from the API). Thanos generates CodeBuild and Cloud Build specs that build the commit, deploy it and record the test environment. First proven on the local cloud fake with a sample SQLite notes site. Tessa's QA skill now says she runs against the environment Thanos deployed, through the environment run, and the portal readiness list shows Tessa from her recorded setup state, never Ready unless that state says her browser launches. On `main` since [PR #124](https://github.com/BeerCanLabs/bcl-fleet/pull/124) (merged December 20, 2026, 6:19 PM MST): `thanos cicd --create` creates the CI/CD job and its permissions (run on the local fake and against fake `aws` and `gcloud` programs; not on a real cloud); `thanos deploy --pr <n> --repo <owner/repo>` posts the deploy record on the pull request (run against a local fake of the GitHub API); the sample product and the local fake use PostgreSQL, and the sample has a `Dockerfile` (run for real on the local fake, with Tessa passing against it). Still open: no CodeBuild or Cloud Build deploy has run on a real cloud; the CI/CD job has not been created on a real AWS or GCP account; the deploy record has not been posted on a real pull request with Thanos's GitHub App; the sample's Docker image has not been built (no Docker on the build machine). See [thanos-environments.md](thanos-environments.md), "GA gap 6 build". |
| 7 | Chuck Finley availability | Setup confirms Chuck Finley is available from the factory house staff for budget governance. | **Met in code, not yet run on a deployed factory.** The install and `factory fleet status` read `GET /api/v1/registry/agents` and report whether `finley` is registered as house staff (`houseStaff: true`) and not in `ERROR`, and say what is missing otherwise. |
| 8 | Finley registered as a fleet agent | Chuck Finley is factory house staff, not a fleet agent the fleet installs. | **Met in code.** The install registers only the six fleet agents. An earlier `<company>-finops` agent is left alone and reported. |
| 9 | Guided setup answers and scope | Guided setup uses the robot chat and asks deterministic questions with structured answers (choices, buttons, lists, picks). It covers fleet setup and configuration, not only product setup. | **Built in [PR #113](https://github.com/BeerCanLabs/bcl-fleet/pull/113), not yet verified on a deployed factory.** Flow's chat at `/ui/setup` asks the fleet configuration questions and the product setup questions with buttons, lists, picks and labelled name fields, and has no "Type your answer here..." box. Fleet configuration is saved from the chat; `/ui/admin/settings` sends a fleet admin to the chat. The tech lead and product manager are picked from factory identities. Specified in [guided-setup.md](guided-setup.md). Guided setup also asks for Thanos's environment and credential reference for each product, with structured answers ([guided-setup.md](guided-setup.md), "Thanos environment questions for a product"). Still open: the fleet admin check is a stub that treats every signed-in person as a fleet admin; the settings JSON API still accepts `azure` as a cloud target; Flow cannot create a Jira project for a brand-new product. |
| 10 | Sign-in | Sign-in to the Product Portal, which setup, registration and approvals depend on, identifies a real person. | **Built, not yet verified on a deployed factory.** The portal signs people in through the factory's own sign-in (OAuth authorization code + PKCE) and asks the factory's `GET /api/v1/whoami` who signed in. A session is created only for the `actor` the factory returns (`portal/src/factory-signin.ts`, `portal/src/server.ts`). `POST /auth/login` with a typed name creates no session unless the development stub is on, and the stub stays off whenever `PORTAL_FACTORY_URL` is set. Design: [portal-sign-in.md](portal-sign-in.md). Still open: a full sign-in with a real person's factory account on a deployed portal, and team members typed by name through the products API must match their factory `actor` for approvals (the chat now picks team members from factory identities). |
| 11 | Archie turns a PRD into an intent map | Given a PRD, Archie turns it into an intent map using the intent map skill. | **Built on `main` since [PR #120](https://github.com/BeerCanLabs/bcl-fleet/pull/120), not yet run against Archie on a deployed factory.** When a factory is configured, submitting a PRD on the product page starts the Archie agent in the factory (`POST /api/v1/agents/<archie>/wake`) with the PRD, the intent map skill (`BeerCanLabs/intent-map`) and how to return the map, using the signed-in person's own factory authorization. The portal reads Archie's run (`GET /api/v1/runs/:id`); a finished run's intent map (an epic map, or an initiative map with its epic maps) is checked and stored as a draft map revision the owner can review and approve, and approval then waits for the owner's go. Failures to start, failed runs and results without a valid map are recorded plainly and publish no map. The portal drafts the map itself only when no factory is configured, and labels that draft "local stand-in". Specified in [archie-intent-map.md](archie-intent-map.md). Still open: no run of Archie on a deployed factory; the installer gives Archie the fleet's `epic-map` skill, not `intent-map` (the request carries the skill instructions); "Send comments to Archie" still revises the map with portal code. Draft [PR #122](https://github.com/BeerCanLabs/bcl-fleet/pull/122) (head `907a285`, CI passing, not merged) builds Dale's intent of about 1:02 PM MST: the fleet ships with Intent Map as a core skill for Archie, and the shipped skill updates automatically to the latest `BeerCanLabs/intent-map` `main`. On that branch the install gives Archie `intent-map` (vendored at `1525ddb`) in place of `epic-map`, and the running portal checks intent-map `main` at start and every 5 minutes, downloads a newer commit unchanged and sends it to Archie with each PRD. It stays a draft: the factory's skill check refuses the unchanged skill package because the skill hard-codes `json-schema.org` in its three schemas and `www.w3.org` in `render/svg.py`, so Archie cannot adopt it as a factory skill, and the install does not register the package on the factory. Until that is resolved, Archie gets the latest skill from the portal with each PRD. |
| 12 | Owner approves and tells Flow to go | The owner approves the map and tells Flow to go, the same way a human would; Flow then runs in the factory and uses Cody, Rev, Thanos and Tessa. | **Built in [PR #117](https://github.com/BeerCanLabs/bcl-fleet/pull/117), not yet verified on a deployed factory.** Map approval locks the map and records Flow as waiting. The locked map page then shows **Tell Flow to go** to a team member whose role holds decision authority, and that go calls `POST /api/v1/agents/<flow>/wake` on the factory with the signed-in person's own factory authorization, handing Flow the product and the approved map revision and asking it to build and deploy the product with Cody, Rev, Thanos and Tessa. Save starts Flow in the factory the same way. Failures are recorded plainly and never fall back to the local stand-in, which is used only when no factory is configured. Specified in [flow-handoff.md](flow-handoff.md). Still open: a go with a real person's factory sign-in on a deployed factory; the default Flow id can be wrong when the installed company slug is not the factory host's first label (set `PORTAL_FLOW_AGENT_ID`); what Flow, Cody, Rev, Thanos and Tessa then do is Flow's job and is checked by the GA acceptance test. |
| 13 | GA acceptance test and test product | The GA acceptance test above passes on a deployed factory, building a test product that is a database-backed website a user can use. | **Not run.** The fleet has not been deployed to a factory and taken through the acceptance test. The test product is defined in [ga-test-product/PRD.md](ga-test-product/PRD.md): Pantry List, a small database-backed website a person can use, with a PRD Archie can take. It is not built yet. |

| 14 | Registered products survive a portal restart | A product registered through the Product Portal stays registered when the portal restarts, for example on a deploy, so its kept drafts, maps, Archie sessions and approvals can still be opened and the GA acceptance test can continue. | **Met in code since [PR #121](https://github.com/BeerCanLabs/bcl-fleet/pull/121), checked by running the portal on `main` at `1d39f48` against a local factory fake.** The running portal starts with a file-backed product registry (`new FileProductRegistry(dataDir)` in `portal/src/server.ts`); `InMemoryProductRegistry` is no longer used by the entrypoint. Registered products are kept in `products.json` in the portal data folder (`PORTAL_DATA_DIR`, default `.portal-data`), with drafts, Archie runs and sessions, map revisions, locks, comments, fleet admin settings (`fleet-settings.json`, `FileAdminSettingsStore`) and known people (see [portal/README.md](../portal/README.md), "Registered products survive a restart"). Run on December 20, 2026 at about 6:03 PM MST: Pantry List was registered, its PRD submitted to Archie (a local factory fake stood in for Archie), and the portal process was stopped and started again on the same data folder. After the restart, the products list, the product page, the drafts, the Archie session and the epic map all opened (HTTP 200), and the team and Flow's run were still recorded. The restart signed the person out, as expected, because sign-in sessions are kept in memory (`MemorySessionStore`); the person signs in again, and nothing is lost. Deploy freezes (`InMemoryProductStartState`) and small-work requests are also in memory only. Still open: not yet run on a deployed portal. |
One earlier docs gap is closed by this change and is not listed above: `docs/it/README.md` said "Cloud provisioning is
out of scope." It now says Thanos provisions cloud infrastructure. Since [PR #116](https://github.com/BeerCanLabs/bcl-fleet/pull/116), the code in `thanos/` plans, creates and destroys product infrastructure on a local cloud fake; no real apply on AWS or GCP has run (gap 5).
