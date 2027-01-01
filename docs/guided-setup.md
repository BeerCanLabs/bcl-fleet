# Guided setup in the Product Portal chat

This page specifies the guided setup and configuration flow that [ga.md](ga.md) asks for
("Guided setup and configuration"). It is written precisely enough to build from: every question the
guide asks, the structured answers it offers, and what each answer saves.

It describes the intended flow. Where the code does not do this yet, [ga.md](ga.md) lists it as a
remaining GA gap.

## Principles

- **One guide, two screens.** Flo's robot chat is the only place to set up and configure the fleet and to
  enable a product for the fleet. Fleet setup at `/ui/setup` is for the fleet admin. Product onboarding at
  `/ui/setup/product` is for a product team enabling their product for fleet management, so the fleet's agents
  can work on it. Each screen shows only its own checklist. Fleet configuration is not a separate admin form
  outside the chat.
- **Deterministic.** Every question offers structured answers: buttons, lists, picks, multi-selects, or a
  confirm button on a suggestion. No answer is read and interpreted. There is no "Type your answer here..."
  box in the setup chat.
- **Names only.** A few answers are inherently names that cannot be picked from a known list: the company
  name, the product name, and (when no known repo or person fits) a GitHub organization, repository. For these, the question shows its own labelled name field with a confirm button, for that one
  name only. A name field never takes an answer that needs interpretation.
- **Team members are factory identities.** Approvals, comments and product access compare the signed-in
  person with team member ids exactly, and a signed-in person is their factory identity (for example
  `user:dale.sackrider`). So the tech lead and product manager are only ever picked from a list of factory
  identities, never typed.
- **Honest status.** Steps that depend on checks or setup that are not built yet are shown as
  "not checked yet" or "not built yet", never as done.
- **Authorization stays as it is.** Unsigned requests are rejected. Only a fleet admin can see or change
  fleet configuration. Settings hold names and rules only, never secrets.

## Who sees what

| Signed-in person | Opens `/ui/setup` and sees |
|---|---|
| Not signed in | The sign-in page. Portal API calls without a session get 401. |
| Fleet admin, fleet configuration incomplete | Fleet setup: the fleet configuration questions first, then the readiness status, then the choice to set up a product. |
| Fleet admin, fleet configuration complete | Fleet setup's start question: **Set up or change fleet configuration**, **Check fleet readiness**, **Set up a product**. |
| Not a fleet admin | Sent on (303) to product onboarding at `/ui/setup/product`. Fleet setup is not offered. If a brand-new product cannot be planned because fleet settings are missing, Flo names the missing settings and says a fleet admin needs to fill them in. |

### Fleet setup and product onboarding are separate screens (intent, December 23, 2026)

Fleet setup is for the fleet admin. Once the fleet is set up, product teams enable their products for fleet
management, which lets the fleet's agents work on them. The two are different jobs for different people, so
they are two screens, and the setup chat calls the second one a product, never a project.

- **Fleet setup**, `/ui/setup`, heading "Set up the fleet". Its checklist is the fleet checklist only: fleet
  configuration, DRAFT drafting table, agents running with LLM access, Chuck Finley available, GitHub App per
  agent, fleet can reach the GitHub organization, Thanos cloud credentials and Tessa test infrastructure. It
  asks no product questions. **Set up a product**, on the start question and on the readiness list, opens
  product onboarding; once nothing is left in the readiness next steps, it is the highlighted choice.
- **Product onboarding**, `/ui/setup/product`, heading "Enable your product for the fleet". Its checklist,
  "Your product", is: new or existing product, name and who it's for, where the code lives, and tech lead and
  product manager. It asks the product setup questions below and nothing about the fleet configuration. A
  fleet admin who opens it also gets a **Back to fleet setup** link, and the plan question's **Set up fleet
  configuration now** opens fleet setup.
- **Who goes where.** The portal decides with the fleet admin check below. A fleet admin who opens `/ui/setup`
  gets fleet setup. A signed-in person who is not a fleet admin and opens `/ui/setup` (including
  `/ui/setup?fleet=1`) is sent on with 303 to `/ui/setup/product`, keeping any other query. Anyone signed in can
  open `/ui/setup/product`; not signed in, both addresses give the sign-in page.
- **Addresses kept working.** `/`, sign-in and the wordmark still lead to `/ui/setup`, which sends each person to
  their screen. `/ui/register` and a link that names a product, `/ui/setup?name=<product>`, go to product
  onboarding (303), keeping the query. The "Set up a product" links on the portal pages lead to
  `/ui/setup/product`. Signed out, each of these addresses gives the sign-in page, which returns to the same
  address, query included, after sign-in.
- **Thanos's environment for a product is asked on product onboarding.** It is a question about one product. The
  fleet readiness list keeps its Thanos cloud credentials item, and its **Set up Thanos's environment for a
  product** button opens `/ui/setup/product?thanos=1`, where a fleet admin picks the product (or **Enable a new
  product instead**). A person who is not a fleet admin who opens that address is told a fleet admin sets it up,
  and goes on to enable their product.
- Each screen keeps its own answers for the browser session, so an unfinished product does not reappear on fleet
  setup. Product answers (and a product's Thanos environment answers) kept under fleet setup's key from before the
  split are moved to product onboarding's key and resumed there; fleet setup says they are kept on product
  onboarding, with a link.
- `GET /api/fleet` (the fleet's modules and agent names) needs a signed-in session, as the setup routes do; with no
  session it answers 401.

The portal tests cover both screens, the redirects and the product wording (`portal/test/guided-setup.test.ts`,
`portal/test/setup.test.ts`, `portal/test/fleet-chat.test.ts`).

The old admin settings address `/ui/admin/settings` sends a fleet admin to the guided chat and gives
anyone else the same refusal as before (401 when not signed in, 403 when signed in but not an admin).

## Fleet configuration questions (fleet admin only)

Flo asks these in order. Before each answer is saved, Flo shows a recap and a **Save fleet configuration**
button. Saving writes the fleet admin settings (the same record `/api/admin/settings` reads and writes),
with the same validation and secret refusal.

**Cloud target (intent, December 20, 2026).** GA is a factory in AWS or GCP, so the fleet admin settings accept only `aws` or `gcp` as the cloud target, whichever way they are saved. On `main` since [PR #135](https://github.com/BeerCanLabs/bcl-fleet/pull/135) (merged December 20, 2026, 10:15 PM MST): `PUT /api/admin/settings` and `PUT /portal-api/fleet-settings` refuse any other cloud target, such as `azure` or another lowercase slug, with HTTP 400 `settings_invalid` and the message "Cloud target must be aws or gcp". An empty cloud target is still allowed on save. A cloud target other than `aws` or `gcp` that was saved earlier is still read as saved, but new-product setup treats it as missing and names the cloud target.

Intended (December 20, 2026): the fleet configuration recap in guided setup never offers **Save fleet configuration** while its cloud target is set to something other than `aws` or `gcp`. A recap kept in the same browser session from before #135 may still hold such a cloud target, such as `azure`; when the chat reaches that recap, including when it resumes it after a reload, it asks which cloud the fleet uses again, offering only **AWS** and **Google Cloud (GCP)**, instead of showing a recap whose Save would be refused with "Cloud target must be aws or gcp". After the fleet admin picks a cloud, the chat goes on as it does after a change of cloud, asking the region again when the kept region is not one of the new cloud's regions, and the recap then shows the picked cloud and can be saved. A recap whose cloud target is `aws`, `gcp` or empty is shown as before.

On `main` since [PR #141](https://github.com/BeerCanLabs/bcl-fleet/pull/141) (merged December 21, 2026, 12:25 AM MST), the fleet configuration recap in `portal/src/ui/flow-client.js` checks its cloud target first. When it is set to something other than `aws` or `gcp`, the chat says the cloud in these answers can no longer be saved and asks which cloud the fleet uses, offering only **AWS** and **Google Cloud (GCP)**, with no Save button. This also covers a session kept at a later fleet question, such as the DRAFT add-on question, that goes on to the recap with such a cloud target. Run on December 20, 2026 at about 11:55 PM MST in a headless browser against the portal started locally and pointed at a local factory fake, signed in through that fake as the fleet admin: a fleet configuration recap kept in the browser session with `azure` as the cloud target was resumed after a reload. On `main` at `eacf10b`, the recap showed "Cloud azure" with **Save fleet configuration**, and Save was refused with "Cloud target must be aws or gcp". On the #141 branch, the chat said "The cloud in these answers is \"azure\", which can no longer be saved. Pick AWS or Google Cloud (GCP)." and asked which cloud, with only **AWS** and **Google Cloud (GCP)** and no Save. Picking **Google Cloud (GCP)** asked the region again, because `us-east-1` is not a GCP region; keeping the other answers led to a recap showing "Cloud Google Cloud (GCP)", and Save worked, storing `gcp` and `us-central1`. Picking **AWS** kept `us-east-1`, and Save stored `aws`. A recap with `other-cloud`, and a session kept at the DRAFT add-on question with `azure`, were also sent to the cloud question and then saved with `aws`. Resumed recaps with `aws`, `gcp` or an empty cloud target were shown with Save as on `main`, and saved. Review fix (December 21, 2026): a cloud target that names a property every JavaScript object inherits, such as `constructor`, `toString`, `valueOf`, `hasOwnProperty` or `__proto__`, is also not `aws` or `gcp`. The recap's check, the Keep button on the cloud question and the recap's cloud name must treat it as not `aws` or `gcp`, looking only at `aws` and `gcp` themselves and not at inherited properties. On the #141 branch before this fix, a fleet configuration recap kept in the browser session with `constructor` as the cloud target was resumed after a reload and showed "Cloud function Object() { [native code] }" with **Save fleet configuration**, and Save was refused with "Cloud target must be aws or gcp"; the cloud question resumed with `constructor` offered Keep "function Object() { [native code] }". After this fix, run on December 21, 2026 at about 12:15 AM MST in the same way: resumed recaps with `constructor`, `toString`, `hasOwnProperty`, `valueOf` and `__proto__` said the cloud can no longer be saved and asked which cloud, with only **AWS** and **Google Cloud (GCP)** and no Save; picking **AWS** led to a recap showing "Cloud AWS", and Save stored `aws`. The cloud question resumed with `constructor` offered only **AWS** and **Google Cloud (GCP)**, with no Keep.

For every question, when a value is already saved, the first button is **Keep "<saved value>"**.

**Ask only what the fleet can't decide (intent, December 22, 2026).** Testing the chat live, the fleet admin found
that most questions asked for things the fleet has an opinion on (repo and board naming rules shown as raw
`{scope_id}` strings, a template question whose only default was "No template (empty repo)", a CI checks
multi-select, board columns and a board to copy), and that the drafting table question did not follow from the
DRAFT answer. The chat now asks only these, one at a time:

| # | Question | Structured answers | Saves |
|---|---|---|---|
| F1 | What is the company's name? It shows at the top of every portal page. | Name field "Company name" (at most 80 characters). | `company_name` |
| F2 | Which cloud does the fleet use for new products? | Buttons: **AWS**, **Google Cloud (GCP)**. GA is a factory in AWS or GCP, so no other cloud is offered. When the saved cloud target is not `aws` or `gcp` (for example `azure`, saved before the settings API refused it), it is not offered as **Keep**. | `cloud.target` (`aws`, `gcp`) |
| F3 | Which region should new products use by default? | Buttons with common regions for the chosen cloud: AWS `us-east-1`, `us-east-2`, `us-west-2`, `eu-west-1`, `eu-central-1`; GCP `us-central1`, `us-east1`, `us-west1`, `europe-west1`. Plus a name field "Another region" for a region not listed (lowercase slug). | `cloud.region` |
| F4 | In which GitHub organization should new products' repos be created? | List of GitHub owners of repos already registered in the portal and the saved organization, if any. Plus a name field "Another organization" (just the name, like `acme`). Then the organization access check below. | `new_product.github_org` |
| F4a | Who at your company may create product repos? | Buttons: **Any product team**, **Fleet admins only**. No answer is suggested or marked. | `repo_creation.who` (`any-product-team`, `fleet-admins`) |
| F5 | Where does a new product's backlog live? | Buttons: **GitHub Projects**, **Jira**. | `new_product.backlog_tool` |
| F6 | "DRAFT keeps the company's architecture work in a repo called the drafting table. I suggest `<org>/<company-slug>-drafting-table`. If DRAFT is already installed in another repo, name that one instead." | Primary button **Use "`<org>/<company-slug>-drafting-table`"** (the company name made into a slug, so "Acme" gives `acme/acme-drafting-table`), the repos already registered in the portal, and a name field "Repo where DRAFT is already installed". | `draft.drafting_table`, `draft.answer` |
| F7 | Let Thanos create and deploy? (Yes is the approval to create cloud infrastructure, deploy, and create or recreate the CI/CD job.) | Buttons: **Yes, Thanos may create and deploy**, **No, Thanos creates and deploys nothing**. No answer is suggested or marked. Not answered means no. | `thanos.deploys` (`yes`, `no`); the portal adds who answered and when. See [thanos-environments.md](thanos-environments.md#let-thanos-create-and-deploy) |

DRAFT is required (owner decision, December 23, 2026), so the chat never asks whether the company uses it. Accepting
the proposal records `want-to-adopt`; naming any other repo records `already-adopted`. The portal cannot see whether
a repo exists, so the choice of button decides it. The name field takes a bare repo name, which goes in the
organization from F4 (`architecture` becomes `acme/architecture`), or `owner/name`. Anything else gets "Enter a repo
name, like `<company-slug>-drafting-table`, or owner/name." A "No DRAFT" answer saved before is read as not
answered: the chat asks F6 again, and the settings API refuses `no-draft` as a new answer. Changing the organization
from the recap clears a drafting table whose owner is the old organization and asks F6 again, proposing the new
organization's `<org>/<company-slug>-drafting-table`. Changing the cloud from the recap asks the region again when
the kept region is not one of the new cloud's, then goes back to the recap.

A fleet configuration draft kept in the browser session is resumed only while the saved settings are the ones it
started from. If someone saved the fleet configuration since (or the draft does not record what it started from),
the chat says so and starts again from what is saved, so a stale draft never overwrites a newer save.

### The organization access check

After the fleet admin names the organization (F4), the chat asks the portal whether the fleet can reach it
(`GET /portal-api/github-org-access?org=<org>`, fleet admin only; an organization name that is not just a name is
refused with HTTP 400). The Portal has no direct internet egress (factory add-on egress is not built yet), and the
fleet reaches GitHub only through each fleet agent's GitHub App, so the check reads what the factory knows: the
agent list and each fleet agent's installations (`GET /api/v1/keymaster/agents/<id>/github-app/installations`),
with the signed-in fleet admin's own factory authorization. It reads only and never calls GitHub itself.

- Every one of the six apps is installed on the organization, on selected repos: "The fleet
  can reach `<org>`", and the readiness item is **Ready**. An app that is on all repos reaches it too, so the item stays Ready,
  with a warning that names the app, and the list of what is left has an open step to limit it ([whats-left.md](whats-left.md)). When the factory
  does not say which repos an app is on, the item says that it is not known. Installing on selected repos is the design, not a gap: the
  agents must not reach every repo in a large organization, so each product team enables its own repos for the apps
  during product onboarding (intent, Dale, December 23, 2026). An answer that does not say which organization an
  installation is on (an older answer listing repositories only, or an installation the factory could not read from
  GitHub) is **Not checked**.
- No fleet agent has a GitHub App installed yet: "I'll check that the fleet can reach `<org>` once its GitHub Apps
  are installed", and the item is **Not checked yet**.
- An app is installed, but only on other organizations: the chat says the fleet can't reach
  `<org>` yet and why, and offers **Use "`<org>`" anyway** and **Enter another organization**. The item is
  **Not ready**. The organization is written into the answers only once it is accepted (after the check, or with
  **Use anyway**), never while the check runs.
- Anything the factory would not confirm (a refused read, an agent it does not have, no factory configured): the
  chat says it can't confirm access yet and why, and the item is **Not checked**. Access is never claimed unless the
  factory confirmed it. A typo-shaped name is still refused by the format check before any of this; the client and
the server use the same check, `/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/`, which also refuses a
leading or trailing hyphen. The chat's check is reused for one portal session and organization for about a minute
(`ORG_ACCESS_TTL_MS`), so picking the same organization again does not read the factory again.

The readiness list carries the same check as **Fleet can reach the GitHub organization `<org>`**.

### Fleet defaults and Advanced options

Everything else has an opinionated fleet default. It is not asked in the chat. The recap shows the answers above,
then a collapsed **Advanced options** section with each default in plain words, never a raw rule string. Each has
a **Change** button that opens the question below and returns to the recap with Advanced options open.

| Setting | Default | Shown in the recap as | Change asks |
|---|---|---|---|
| `cloud.environment` | `dev` | "New products use the dev environment" | Which environment name should new products use? (**dev**, **devspace**, **test**, **staging**, **prod**, or a name) |
| `new_product.repo_name_rule` | `{scope_id}` | "Repos are named after the product ID, e.g. widget-shop" | How should new repos be named? (after the product ID; with "app-" in front; after the product name) |
| `new_product.repo_visibility` | `private` | "New repos are private" | Who should see new repos? (**Private**, **Internal**, **Public**) |
| `new_product.repo_template` | empty | "New repos start empty" | New repos start empty. Should they start as a copy of a template repo instead? |
| `new_product.base_branch` | empty | "Changes merge into the new repo's default branch" | Which branch do changes merge into? |
| `new_product.required_checks` | empty | "No extra required checks. The fleet's own merge gate still applies: Rev's review, the jury's tally, and whatever CI the repo runs." | The same sentence, then extra checks to pick (**test**, **build**, **lint**) and **No extra checks** |
| `new_product.board_title_rule` (GitHub) | `{name}` | 'Boards are named after the product, e.g. "Widget Shop"' | How should a new product's board be named? |
| `new_product.board_columns` (GitHub) | Backlog, Ready, In progress, In review, Done | the columns | Which columns should a new board have? |
| `new_product.board_template_project` (GitHub) | empty | "Copy columns and fields from an existing board (optional)": "Not copied: boards are built from the columns" | This is optional. Should new boards copy their columns and fields from an existing board? |
| `new_product.jira_project_key_rule` (Jira) | `{SCOPE}` | "Jira keys are the product ID in capitals, e.g. WIDGETSHOP" | How should a new Jira project key be formed? |

`required_checks` is written into the new repo's `sdlc.yaml`; Rev's review gate does not approve while the
required checks are not green. With none listed, the fleet's own merge gate still applies.

The defaults fill only empty settings. The chat fills them when it loads the saved settings, and the server applies
the same defaults (`withFleetDefaults` in `portal/src/admin/schema.ts`) when it reads the settings, so
`missingNewProductSettings` and the new-product plan never call a defaulted setting missing. Only the company name,
cloud target, region, GitHub organization and backlog tool can be missing. Saved values stay as they are.

A setting that equals its fleet default is saved empty. The settings schema has no separate "unset", so empty means
"use the fleet default": the chat leaves default values out of what it sends, and `PUT /portal-api/fleet-settings`
also empties any submitted value equal to its default (`withoutFleetDefaults`) before saving. A later change to a
fleet default therefore reaches fleets that never chose a value of their own; a value the admin chose is kept.

After saving, Flo shows the readiness list. Its **DRAFT drafting table** item says "Needed: ..." until a drafting
table and its answer are saved (the settings API refuses one without the other). For a new drafting table
(`want-to-adopt`) it is **Not set up**, and says "Next: run the DRAFT setup step" with the command, because that is
done by the command-line DRAFT setup step
(`portal/src/setup/cli.ts`), not by the chat. Once DRAFT is set up there, the admin picks **DRAFT is now set up in
"..."** on the drafting table question, which records `already-adopted` and marks the item done.

## Fleet readiness status (fleet admin only)

After fleet configuration, Flo shows one status line per setup item from [ga.md](ga.md) ("What setup
includes"). Each line says what the portal can actually tell:

| Item | What the status says today |
|---|---|
| Fleet configuration | **Done** when every setting a brand-new product needs is saved; otherwise **Missing:** the names of the missing settings. |
| DRAFT add-on | **Answered:** the saved answer; or **Not answered yet**. |
| Fleet agents running with LLM access (Flo, Archie, Cody, Rev, Tessa, Thanos) | On a portal pointed at a factory, from the factory (see "Readiness checks the fleet agents and Chuck Finley from the factory" below): **Ready**, **Not ready** or **Not checked**, with each agent that is not ok named. With no factory configured, **Not checked yet**. |
| Chuck Finley available (factory house staff) | On a portal pointed at a factory, from the factory's agent list (see below): **Ready**, **Not ready** or **Not checked**, with the reason. With no factory configured, **Not checked yet**. |
| One GitHub App per fleet agent | With no factory configured: **Partly configured** or **Not configured:** lists which agents have a configured app, Thanos included. On a portal pointed at a factory, see "Readiness checks each fleet agent's GitHub App from the factory" below. |
| Fleet can reach the GitHub organization `<org>` | From the organization access check above: **Ready**, **Not ready** or **Not checked yet**. With no factory configured, **Not checked yet**. |
| Thanos cloud credentials and environment | From `thanos readiness` for the fleet's test product (see "The fleet's test product" below): **Ready**, **Not configured**, **Not reachable** or **Not checked**, with the reason. **Not configured** until the fleet's test product is created. |
| Tessa Playwright and test infrastructure | From Tessa's recorded setup state (`node qa/src/setup.ts`): **Ready**, **Not set up** or **Not checked**, with the reason, and whether a test environment is recorded for the fleet's test product. |

The detail text is plain: the GA gap an item belongs to is kept in the readiness data (`gap`) but not shown to the
fleet admin. Agents that share a problem are named once: when all six agents are in `PENDING_BUDGET`, the agents
item says "Not ready: all six fleet agents are waiting for the fleet budget." instead of repeating "state
PENDING_BUDGET stops it from running" six times. The agents item also lists what the agents still wait for
(`needs`: `budget`, `model`).

### Every setup screen shows the next step (intent, December 29, 2026)

A fleet admin who follows fleet setup should always see what to do next, and no screen should end without a way on
([#266](https://github.com/BeerCanLabs/bcl-fleet/issues/266)).

1. **A missing GitHub permission names the app and links to it.** When an agent's GitHub App lacks a permission, the
   screen names that app and the permission in GitHub's own words (for example "Administration: Read and write") and
   gives two links: the app's **Permissions & events** page on GitHub, and the installation on the fleet's organization
   where an owner accepts the change. Both are built by the portal on GitHub's own web origin (`https://github.com`, or
   `PORTAL_GITHUB_WEB_URL`) from checked names, and the chat shows no other address as one of them.
   - **Renamed apps.** The factory keeps the app's name from when it was created, so after a rename on GitHub that name
     is out of date. The factory reports the app's current name (`currentApp`), owner (`appOwner`) and installation id
     (`installationId`) from GitHub, and the portal uses those. When the factory does not report the current name, the
     portal does not show the stored name: the first link opens the organization's list of GitHub Apps, and the screen
     says to open the agent's app there, then **Permissions & events**. When the change only needs to be accepted, the
     first link opens the installation, and the next one opens that list. Without an installation id, the accept link
     opens the organization's list of installed GitHub Apps.
   - **Checking the permission once.** The fleet's test product step reads Flo's permission to create repos at most once in one
     request and uses that answer again. When the factory does not answer, the step keeps the permission and links saved
     with Flo's run.
   - **Flo's permission to create repos is checked before she starts.** Before a brand-new product's run starts, the portal reads
     Flo's GitHub App on the fleet's organization from the factory. When the factory shows that the app lacks
     Administration (write), Flo is not woken and the screen says so with the links. When the factory cannot say, Flo
     starts as before. The fleet's test product step shows this before the admin presses the button.
   - **Flo keeps Administration (write).** It is part of her minimum, so an app without it is reported in the GitHub Apps
     item like any other missing permission.
   - The factory reports the app's own permissions. A permission that was added but not yet accepted on the
     installation therefore looks present. When Flo's run then stops with `app_cannot_create_repos`, the screen says to
     accept the change and links to the installation.
2. **The Fleet setup checklist is navigation.** Each item in the left checklist is a button that works with a mouse and
   with the keyboard. Opening one shows that item's status, why it is not done, and what to do about it. An item with
   no action of its own says so and offers the next step of setup.
3. **One organization for the GitHub App check.** The readiness GitHub App item checks each agent's app on the fleet's
   configured GitHub organization only, the same way the GitHub Apps step does. Apps an agent has on other accounts do
   not count. Before an organization is saved, the item says to save one. After a change on a setup step, the checklist
   is read again.
4. **Flo's run is followed on the screen.** After Flo is started, the screen asks the portal again every few seconds and
   shows how far she is. When she ends, it says plainly whether she succeeded or failed, why, and what to do next.
   - **A run that ends with no answer says so.** The factory does not keep the final answer of an ordinary run. When a
     finished onboarding run holds no onboarding answer, the portal looks at Flo's GitHub App again. If Administration
     (write) is missing, that is the reason it gives. Otherwise it says plainly that Flo's run ended without an answer
     the portal can read, so the portal cannot tell what she did, and gives the run id for a factory admin. When the
     factory kept a reply from Flo in words, the screen shows that reply.
   - The note that Thanos still needs the test product's cloud account and credential reference is shown only while no
     environment is recorded. When a followed run fails, the earlier note is removed.
   - When the factory's reason for a failed run holds something that looks like a password or key, the portal records the
     failure with a note that the reason is not shown and can be read in the factory.
   - A failure found before Flo starts is shown once.
   - The fleet's test product step shows **Fleet readiness** in the header. After Flo succeeds there, the main button is
     the first pending setup action, including letting Tessa and Thanos start their CI jobs and letting Cody work in the
     products' repos.
   - **Next: back to fleet setup** opens fleet readiness (`/ui/setup?readiness=1`), also after deciding about the fleet's
     test product's repo. It does not start the fleet configuration questions.
5. **Honest wording and a clear primary button.** The item about what the agents cannot do yet says that Cody cannot
   build only when the factory has no workspace for coding agents. When no product has a repo yet, it says that Cody
   starts once one has. Every fleet setup step has one primary button that leads on. While the fleet's test product
   exists but has no repo, readiness leads back to it.

### Readiness next steps (intent, December 22, 2026)

The buttons after the readiness list lead to what the fleet admin needs to do next, in this order: create the
GitHub App for each fleet agent, set the fleet budget, choose each agent's model (map demos d8, d9 and d10 in
[maps/fleet-install-portal.epic-map.json](maps/fleet-install-portal.epic-map.json)). The first button is one honest
primary button for the first unfinished step. The page shows
what is left as one list, which an AI can read too ([whats-left.md](whats-left.md)). The button is for the step that is next
there. All three are in the Portal (see "Guided setup creates each fleet agent's GitHub App" and "Guided setup sets the
fleet budget" below, and "Choose the agents' models" in whats-left.md). On a portal that cannot work out the list, the order is:

1. **Next: create each agent's GitHub App** while the GitHub Apps item is not Ready;
2. else **Next: set the fleet budget** while an agent waits for the fleet budget;
3. else **Next: create the fleet's test product** while it has not been created and the Thanos item is not Ready
   (see "The fleet's test product" below);
4. else **Next: choose each agent's model** while an agent has no approved model.

Picking the models button asks which model the agents use. Then come **Create the fleet's test product** (while it has not been created and it is not the next
step) or **See the fleet's test product** (once it exists),
**Set up a product**, **Change fleet configuration**, **Set up Thanos's environment for a product** (only once a
product is registered, since that environment is per product) and **Check again**.

### Guided setup sets the fleet budget (map demo d9, December 23, 2026)

The fleet admin picks one monthly budget for the whole fleet. The portal splits it across the six fleet agents by how
much each is expected to use (Cody most, then Rev with the jurors; none less than 5%) and
sets each agent's monthly budget on the factory, which is the budget Chuck Finley holds each agent to. An agent stays
held for its budget until then.

1. **The view.** **Next: set the fleet budget** (or `/ui/setup?budget=1`) lists the six agents with their monthly
   budget (**No budget yet** or the amount) and whether each is waiting for its budget, waiting to be deployed, or
   running (`GET /portal-api/fleet-budget`, fleet admin only). It says the factory's own monthly total when the
   factory states one (`GET /api/v1/spend/budgets`).
2. **The amounts.** The admin picks from $50, $100, $150, $200, $300 and $500 a month, trimmed to the factory's
   monthly total (the total itself when it is below $50; none when it is $0, or when the factory's total cannot be
   read, so an amount is never offered uncapped). No amount is typed in.
3. **Confirm.** The portal says the amount and each agent's share before anything is set.
4. **Set.** `POST /portal-api/fleet-budget` with `{ "monthlyUsd": <an offered amount> }` (a JSON body only; any other
   amount is refused with the offered list). The portal splits the amount by expected use, in cents (the leftover cents go to
   Cody, who writes the code), and sets each agent's monthly budget with the admin's own factory authorization
   (`PUT /api/v1/budget/agents/:id`, body `{ "budgetUsd": { "perMonth": <share> } }`). The factory then moves each
   agent held for its budget to waiting for a deploy, and the portal starts that deploy
   (`POST /api/v1/registry/agents/:id/deploy`). An agent already running is not deployed again.
5. **Plain answers.** A budget the factory refuses is named with the reason (for example, only a factory admin or
   budget owner can set it). Then no agent is deployed, because the fleet total is short of the amount chosen; the
   answer names who has the new share. An agent that was not deployed (the factory did not move it to waiting for a
   deploy, or its deploy was refused) is named too, and the answer is never a plain success.

Code: `portal/src/setup/fleet-budget.ts`, the expected use in `portal/src/fleet/expected-use.ts`, the routes in `portal/src/server.ts`, and the step in
`portal/src/ui/flow-client.js`. Tests: `portal/test/fleet-budget.test.ts`, `portal/test/fleet-chat.test.ts`.

### Setup shows whether a failed deploy starts Thanos

The readiness list has "A failed deploy starts Thanos". It is read from the factory as the signed-in fleet admin: ready when his
webhook is set and its secret is stored. While the secret is missing it lists the steps, which are on the factory and in the
product's cloud; the portal never takes the value. When the webhook is not set, it says who sets it.

### Setup shows whether lost work is picked up by itself

The readiness list has "Lost work is picked up by itself" ([flow-handoff.md](flow-handoff.md), "Lost wakes"). It is ready when Flo's webhook is set on the factory and the
portal and the factory share its secret. **Let the portal wake Flo when work stands still** makes the secret and stores it, as the signed-in admin (`POST /portal-api/flow-hook`).
The same happens when someone who may do it saves a product or tells Flo to go. The secret is on no page and in no log. When the webhook is not set, or the run checks are off, the item says that the work on a map stops when an agent's run is lost, and that it goes on by itself once this is set.
The portal wakes her when nothing has happened for an hour. On the factory it cannot see whether a run is still going, and the item says that too. One refused call changes nothing; refusals for over an hour make the item "Not ready" until the button is pressed or a call is accepted again.

### Setup shows whether Tessa and Thanos may start their CI jobs

The readiness list has "Product teams set up repos with one GitHub sign-in" on a factory that offers it ([github-repo-setup.md](github-repo-setup.md#once-for-the-factory)): what is missing, each exact value, and
the button that allows it on the factory as the signed-in admin (`POST /portal-api/github-sign-in`).

The readiness list has "Tessa and Thanos may start their CI jobs" as soon as a product has a repo ([agent-ci-jobs.md](agent-ci-jobs.md)). It is ready when
both agents' policies on the factory list the job of every product, and Flo last found the two workflow files in each repository.

- **The portal writes the entries itself**, with the rights of the person who added the product, when Flo has finished with it, and again with
  the rights of whoever tells Flo to go on a map. Nobody is asked, and nobody else's rights are used. A refusal stops neither.
- **What is missing is shown** with its exact repository, workflow and branch, also for products from before an upgrade. **Let Tessa and Thanos start
  their CI jobs** writes all of it at once, as the signed-in admin (`POST /portal-api/agent-jobs`). The rest of each policy is kept.
- Until Flo has named a repo's default branch, the base branch of the fleet configuration stands for it, or `main`. When she names
  another one, the entry is replaced.
- The factory lets one agent have 1,000 such entries. The item says when there is no room.
- Once each product has its own team ([factory-teams.md](factory-teams.md)), the factory writes these entries together with the team, and no admin is needed for a new product.

Code: `portal/src/setup/agent-jobs.ts` and `access/agent-policy.ts`. Tests: `portal/test/agent-jobs.test.ts`.

### Setup shows whether Cody can work in each product's repo

The readiness list has "Cody can work in the products' repos" as soon as a product has a repo. It compares those repos with the ones
in Cody's policy on the factory ([it/install-path.md](it/install-path.md), "Cody's workspace") and names each that is missing, with the exact
values an admin can enter there. **Let Cody work in the products' repos** adds them with the signed-in admin's own rights on the factory
(`POST /portal-api/cody-repos`). Adding a product, and telling Flo to go, do the same for that product's repos when the person may; when not, Flo starts all the same.
Once each product has its own team ([factory-teams.md](factory-teams.md)), Cody may work in its repos without this, and the item counts them as ready.

### Setup shows whether stories run at the same time

The readiness list has "Stories run at the same time" on a factory with teams: ready when the policies of Cody, Rev and Tessa name
a team ([it/install-path.md](it/install-path.md), "Stories at the same time"). When one does not, it says which, and that a factory
admin runs `factory fleet upgrade`. When the factory has chat channels that belong to a team, it says that instead, because an upgrade
would not change it. On a factory without teams, or while one of the three is
missing there, the item is not shown.

### Setup gives each product its own team

The readiness list has "Each product has its own team" on a portal that the factory installed. A fleet admin approves it once and says how many new products in 24 hours
are normal; when more are added, the item says that new ones are paused, with the button that switches them on again (`/portal-api/setup-approval`). While they are paused, fleet admins see a notice on every page of the portal
that leads there (`/ui/setup?teams=1`).
What it approves and what follows is in [factory-teams.md](factory-teams.md).

### Setup shows each juror's model and price

The readiness list has the item **Review jurors** (`jurors` in `GET /portal-api/guided-setup`, fleet admin only, on a
portal pointed at a factory). For each juror it names the model and its price for input and output. The models are the
ones granted to the fleet's juror helper (`<company>-juror`) that the factory still offers, in the factory's order, which is
how Rev's juror tool takes them ([rev-flip.md](rev-flip.md)). Votes and replacements use the later ones too, so the item
names and checks those as well.

It is **not ready** when:

- the helper is missing, or a juror has no model of its own;
- a model has no price in the factory's model list, or is no economy model while the jurors' tier is `economy`. The factory
  has no tiers, so an economy model is one whose output costs at most $2 for a million tokens, the fleet definition's
  `fleet.models.economy_max_output_usd_per_mtok`. For the other tiers the fleet has no price rule, and nothing is checked;
- Rev may not start the helper: its policy on the factory does not list it, or its setting `SDLC_JUROR_ID` does not name it.
  The install sets both.

It is **not checked**, never ready, when the factory does not let the portal read one of these. It is checked for the shipped
juror count and tier; a product may set its own ([tunables.md](../process/tunables.md)). Code:
`portal/src/setup/juror-models.ts`. Tests: `portal/test/factory-readiness.test.ts`, `portal/test/estimate-vs-recorded.test.ts`.

### The fleet's test product (intent, December 23, 2026)

The fleet admin's new-product guidelines (fleet configuration: GitHub organization, repo name rule, board title rule,
backlog tool, cloud, region and environment) also make the **fleet's test product**: a brand-new product the fleet
admin owns, which Thanos's environment and Tessa's tests are set up and checked against. So fleet setup can finish
before any product team registers a product (#197).

1. **The step.** **Next: create the fleet's test product** (or `/ui/setup?testproduct=1`) shows the plan from the
   saved guidelines (`GET /portal-api/new-product/plan?name=Fleet%20test%20product&scope_id=fleet-test-product`): the
   repo name, the board title and the cloud. The fleet admin confirms before anything is made.
2. **Create.** `POST /portal-api/fleet-test-product` (fleet admin only, a JSON body only; anything in the body is
   ignored). It registers a brand-new product with the id `fleet-test-product`, the name "Fleet test product", a
   purpose saying it is the fleet's test product, the fleet admin as product owner, tech lead and owner, and the mark
   `fleetTest: true` (kept in the registered products file across restarts). It goes through exactly the same path as
   a product team's brand-new product (`POST /portal-api/products` with `kind: "new"`): the saved guidelines check, the
   team identity check, registration, then Flo's run with the same defaults, so Flo creates the repo, the board and
   the first commit of `sdlc.yaml` as for any product. The answer is 201 with the product and Flo's run.
3. **Once only.** When the test product already exists, the same POST answers 200 with it (and its Flo run, refreshed
   from the harness while it is still going), and makes no second one. Two POSTs at the same time get the same answer:
   the second waits for the first. `GET /portal-api/fleet-test-product` shows it (or `product: null` with the plan
   before it is made). When the guidelines are not complete, the POST answers 409 `new_product_not_configured` with
   the missing settings, as the products route does.
4. **A failed Flo run is started again.** When the test product exists and its Flo run failed (after refreshing it
   from the harness), the POST starts Flo again with the same defaults, records the new run, and answers 200 with it.
   The chat then offers **Start Flo again**, which sends that POST.
5. **The id is kept.** The id `fleet-test-product` is kept for the fleet's test product: registering any other product
   with it (for example one named "Fleet test product", whose id would be that) is refused with "the product id
   fleet-test-product is kept for the fleet's test product; choose another id or name", and
   `/portal-api/scope-available?id=fleet-test-product` answers `available: false` with `reason: "reserved"`. A product
   that already held the id in an older products file is not taken over: 409 `fleet_test_product_id_taken`.
6. **Thanos's environment from the guidelines.** Thanos's environment record needs a cloud account and a credential
   reference, and those are not in the guidelines, so the portal does not write a partial record and never invents
   them. The route's answer carries `prefill` (cloud, region and environment from the saved cloud settings) while no
   environment is recorded, and the chat's button **Answer Thanos's questions for the fleet's test product** opens the
   Thanos environment questions (`/ui/setup/product?thanos=1&product=fleet-test-product`) with cloud, region and
   environment already filled in from the guidelines, asking only what is not in them (E5 to E9).
7. **Readiness from the test product.** The Thanos and Tessa readiness items are checked against the fleet's test
   product, not the product teams' products, and name it:
   - no test product: "Not configured: the fleet's test product has not been created yet. Create it from the saved
     new-product guidelines." (plus any environments recorded outside the portal); Tessa's item adds that no test
     environment can be checked yet;
   - test product with no environment: "Not configured: the fleet's test product fleet-test-product has no environment
     recorded yet: answer its cloud account and credential reference." followed by where its cloud, region and
     environment come from;
   - with an environment: the state, then "the fleet's test product fleet-test-product:" and Thanos's own check (for
     example "Ready: the fleet's test product fleet-test-product: Ready: aws ..."). Tessa's item says whether a test
     environment deployed by Thanos is recorded for the fleet's test product.
8. **Out of product teams' lists.** `GET /portal-api/products`, `GET /api/products`, the products page, and the
   guided setup choices and product count leave the test product out. The fleet admin sees it only on fleet setup and
   this route. Its repo claim still counts, so a product team's product cannot claim the same repo.

Not part of this step: running Tessa's Playwright setup, and the Keymaster secret for Thanos.

Code: `portal/src/setup/thanos-env.ts` (`fleetTestProductReadiness`), the route in `portal/src/server.ts`, and the
step in `portal/src/ui/flow-client.js`. Tests: `portal/test/fleet-test-product.test.ts`.

### A brand-new product on a factory: Flo creates its repo, board and sdlc.yaml (decision, December 24, 2026)

On a factory, Flo onboards a brand-new product, including the fleet's test product, with the `onboard-product` skill
([skills/onboard-product](../skills/onboard-product/README.md), #202). The portal does not create repos or boards and
never calls GitHub for it.

Where the factory offers it, the person who saves the product creates the repo with their own GitHub authorization, and Flo is
started after that ([github-repo-setup.md](github-repo-setup.md)). She finds her mark on the repo and goes on with it as hers.

1. **What Flo is given.** When a brand-new product is saved (or the test product is created, or **Start Flo again**
   is sent), the portal wakes Flo with `product-saved`, the fleet configuration, and an `onboarding` object computed
   from the saved new-product guidelines (`planNewProduct` and `buildSdlcYaml`): `org`, `repoName`, `repo`,
   `visibility`, `template`, `description`, `boardTitle`, `boardColumns`, `boardTemplate`, `baseBranch`,
   `commitMessage`, `mark` and `sdlcYaml`, the exact file text. The board is not known before Flo creates it, so `sdlcYaml`
   has `__board__` where the board goes, and the skill puts the board (`org/projects/N`) there. Flo invents nothing.
   When the guidelines are not complete, Flo is not woken and the run is failed with "Flo was not started, because
   fleet configuration is missing <settings>. Fill it in, then start Flo again."
2. **What Flo does.** It calls `create_product_repo`, then `create_linked_board`, then `commit_sdlc_yaml`, and ends
   its final answer with one json block: `{"onboarding": {"repo", "board", "boardUrl", "sdlcCommit", "branchProtected", "ownership"}}`, holding only
   values the tools returned, or with `stopped` when a tool refused. Each tool is safe to repeat: a repo Flo made for this product in an earlier try,
   a board with that title already linked to the repo, or an identical `sdlc.yaml` is returned as it is. A board that
   is not linked to the repo is never touched (except that a template board copied but left unlinked, with that title
   and no item, is linked rather than copied again), a different `sdlc.yaml` is never overwritten, and nothing is
   committed to a branch that does not exist. A repo that more people can see than the configuration asks for, such as
   a public one when private is asked, is refused.

   In a repo Flo created, the skill then adds a starter workflow that reports a check named `test`, so pull requests
   can merge from the start, and protects the default branch with a ruleset (pull request with one approval, approvals
   dismissed on new commits, status check `test`, no force push or deletion) and reads it back. When the GitHub plan
   or permission does not allow a ruleset or the workflow, Flo's answer says so and why. A repo that already existed
   is not touched until it is proven to be the team's (below). Then it gets no workflow, and its branch is protected only if a person says yes to that. The portal records `branchProtected` on the
   product. For existing repos nobody asked to protect, the wake holds `branchCheck` and Flo only looks
   (`check_default_branches`). She looks again at every go on an approved map, since rules change. The product page and the run's progress always say whether the default branch is protected
   and when Flo looked. When it is not, or nobody has confirmed it, they, and the setup chat if the run ends while it is
   open, warn that an agent could merge its own work, and work carries on.
3. **Flo's GitHub App permissions.** Flo's minimum permissions include Organization projects (write) on the
   organization, so readiness ("GitHub Apps with the permissions correct for that agent") and the GitHub App guided setup
   creates both ask for it. They also ask for Administration (write), with which Flo creates a repo and protects its
   default branch, and which her app keeps ([it/install-path.md](it/install-path.md#github-app-for-each-fleet-agent)). They ask for Workflows (write) too, for
   the starter workflow; an app that already exists needs it added and accepted on GitHub ([it/install-path.md](it/install-path.md)). Without Administration (write), the skill answers "Flo's
   GitHub App cannot create repos in <org>: it needs Administration (write) there."
4. **Success only when it happened (#203).** When the factory reports Flo's run DONE, the portal reads Flo's
   answer, read from the whole result (the shown result is cut at 2000 characters) and kept on the run record. The
   planned organization, repo and board title are kept on the run record when it starts. Only when Flo's answer
   names the planned repo (compared without case), a board in the planned organization (`org/projects/N`) and the
   `sdlc.yaml` commit does the portal claim the repo, record the board, its address and the commit on the product, and
   show "Flo's run <id> in the factory onboarded <name>: repo ..., board ..., sdlc.yaml commit ...". Otherwise the
   run is **failed** and says what is missing, for example "Flo's run <id> in the factory finished, but no repo was
   created, no board was created and sdlc.yaml was not committed for Fleet test product. Start Flo again to finish
   onboarding; each step is safe to repeat." A repo Flo did report is still claimed ("The repo <repo> is
   recorded."). Another repo or a board in another organization is refused and nothing is recorded, for example
   "Flo's run <id> in the factory reported the repo <repo>, but onboarding asked for <planned> for <name>, so nothing
   was recorded. Start Flo again." For the fleet's test product, **Start Flo again** then retries. A run recorded as succeeded before
   this check, on a brand-new product with no repo, board or commit, is checked the same way the next time it is read.
   A run the owner's go on an approved map started is marked `map-handoff` and is never checked as onboarding.
   The portal on a factory cannot read GitHub, so it relies on Flo's structured answer; it does not record whether
   Cody and Rev can see the new repo (readiness checks the apps' installations).
5. **Getting the skill onto an installed Flo.** Run the installer again (`node fleet/cli.ts <factory-url>`). It
   registers the `onboard-product` package in the factory's skill catalog and asks to adopt it on Flo; a factory
   admin approves the adoption, which redeploys Flo with the skill.

Code: `onboardingInput`, `onboardingReport` and `finishOnboarding` in `portal/src/setup/factory-flow.ts`; the skill in
`skills/onboard-product`. Tests: `portal/test/factory-onboarding.test.ts`, `skills/onboard-product/tests`.

### Branch protection on an existing repo (decision, December 27, 2026)

Flo never adds branch protection to a repo that already existed without an explicit yes.

- When someone enables an existing product, the chat names the repo, says which rules would apply and what could stop
  merging, and offers **Yes, protect it** and **No, leave it as it is**. No answer counts as no, and the recap shows it.
- The answer is saved with the product by `POST /portal-api/products` (`protectBranch: true`), which only a signed-in
  person can use, with the same rights as saving the product. An agent's credential is refused. The portal records who
  said yes, for which repo and when, from the sign-in and not from the request.
- Only then does Flo's wake hold `branchProtection`, and she calls `protect_default_branch` of the `onboard-product`
  skill for that repo. The product page and the run's progress show what she reports.
- Who may say yes follows the company's answer to who may create product repos, and the yes takes effect only after the
  repo is proven to be the team's. Both are described below, and both hold for a fleet admin's own product team too:
  being a fleet admin does not show who owns a repo.

### The board of an existing product (January 1, 2027)

Flo keeps the stories on the board that `sdlc.yaml` on the main repo's default branch names. While the portal knows no board of an existing product, each start of Flo
asks for it (`boardSetup` in her wake), and she calls `find_or_make_board` of the `onboard-product` skill:

- The file names a board Flo can see: that one is used, and nothing is changed.
- The file names none, such as one that says Jira, or one she cannot see: she changes nothing and says exactly what to change in it. An `sdlc.yaml` that is there is never overwritten.
- There is no file: she makes a board linked to the repo, by the same rules as for a new product, opens a pull request with the file, and merges it. With Jira as the
  backlog tool she makes none and says so.

**The yes.** Connecting the product is the yes for this one file, and for nothing else. It is said before that, where the product is connected and where Flo is started: in the chat,
on the page "Repo on GitHub", in the steps `connect-github` and `add-agents`, and in the description of each call that does it. Only an admin of the repo can give it. The portal
knows one by the GitHub sign-in, or by a one-time code that an admin posted. A code of someone who may only write to the repo connects it too, and then a person merges. With each
connection the portal keeps that this was said (`toldBoard`). One from before version 0.48.3 does not have it, so there a person merges the pull request, once.

**What she merges.** Only the pull request her tool opened: from her branch `fleet/sdlc-yaml`, one commit, exactly the new `sdlc.yaml`. Her tool writes that file:
the portal gives only the product's id, name and people. Before the merge the tool reads the file at the commit it merges and compares it with what it would write. When somebody
changed it, or had prepared the branch, a person merges, and the reason names what differs. Only when GitHub calls it clean and no check
failed, still runs or may still start, and only the commit she looked at. She changes no protection and goes around none.

**When it has to wait.** The portal keeps the pull request on the product (`boardPull`), with what it waits for. Nobody starts Flo again:

- When the repo's rules ask for a person, or a check failed, `add-agents` has the link to the pull request and what to press.
- While checks run, `add-agents` is `working`.
- A portal cannot read a repo's files, so Flo looks again. With the run checks (docs/flow-handoff.md, "Lost wakes") the portal wakes her by her webhook after 5, 15, 30 and 60
  minutes, then hourly for a day, then once a day for a week, and stops when it is merged. The step says when she looks next. Only the run checks start a look, never a `GET`.
- "Look now" makes her look at once. It is the same call that starts her again. Where the webhook is not set up, the step says so, and that is the only way.
- The portal reads what she found with its service credential. Without one it reads it when somebody opens the product.

When a person closed the pull request, she opens no other. `add-agents` then says to reopen and merge it, or, when it was merged and `sdlc.yaml` was removed later, to add the
file again. The portal wakes her once a day for a week to see whether that was done. "Look now" works too.

The portal records the board, its address and the file's commit as for a new product. Until then telling her to go on a map is refused (409 `product_not_set_up`), because she would
stop at the first story. A product whose map she was told to go on before, or whose stories are under way, is left as it is. This start creates no repo and protects none, so the
company's answer below does not limit it.

Flo needs version 0.6.8 of `onboard-product` and 0.4.16 of `rules` for it; with older ones a start that asks for the board says so.

Code: `boardSetupInput` and `finishBoard` in `portal/src/setup/factory-flow.ts`, `portal/src/setup/board-looks.ts`, `boardWanted` and `lookAtBoards` in `portal/src/server.ts`.
Tests: `portal/test/factory-onboarding.test.ts`, `portal/test/repo-ownership.test.ts`, `portal/test/steps.test.ts`.

### Who may create product repos (decision, December 27, 2026)

Whether any product team may create a product repo is the adopting company's rule, not the fleet's. Fleet setup asks for
it, and the fleet recommends no answer and marks none.

- **The question.** "Who at your company may create product repos?" with **Any product team** and **Fleet admins only**.
  It is saved with the fleet configuration as `repo_creation.who` (`any-product-team` or `fleet-admins`). A fleet admin
  can change it in the recap at any time. The portal records who answered and when (`answered_by`, `answered_at`) from the
  sign-in, never from the request; saving the same answer again keeps the record. The fleet installer asks no company
  settings, so the portal is the only place where this is answered.
- **Not answered.** An install from before the question has no answer. Until there is one, only a fleet admin may create a
  product repo. Nothing is assumed: readiness lists the question as missing, and fleet setup asks just the questions that are open.
- **Where it holds.** The server decides, whatever the chat shows: when a brand-new product is saved, when a yes to
  protecting an existing repo is saved, and each time Flo is started again for either. A product team that may not is
  answered 403 `repo_creation_not_allowed`, with a sentence that says the company limits this and that a fleet admin can do
  it. Nothing is saved and Flo is not woken. An existing product without a yes to protection is saved whatever the answer.

### A repo is registered only by someone who can write to it (December 28, 2026)

When the factory offers the GitHub sign-in, an admin of the repo shows it there instead, and nobody posts a code
([github-repo-setup.md](github-repo-setup.md)). What follows is for a factory that does not.

Naming a repo is not enough to have it. On a portal pointed at a factory, an existing product is saved without its repo, and
the repo is registered once it is shown to be the team's. Until then the product asks for it (`reposToProve`), agents are
not told of it, Flo is not woken to onboard it, telling Flo to go on a map is refused (409 `repo_not_registered`), and another
product may still show that the repo is theirs.

1. After **Save** the chat offers **Get a code**, the same one-time code as below.
2. Someone who may write to the repo opens a new issue there with the code in it.
3. **It's posted, check it** wakes Flo with the code's hash. Her tool `check_repo_access` finds the issue and asks GitHub for
   its author's permission: write or admin counts. It reads only.
4. Flo then onboards the product, and protects the default branch if someone said yes to that and an admin posted the code.
5. The portal compares the code she brings back with the one it gave out, registers the repo and records who asked, which
   GitHub login posted it, and when.

When the check does not show it, the repo is not registered, and the person can check again, get a new code or choose
**Use another repo** (`action: "other-repo"`), also while a check is stuck. A product that has another repo already can go on
without this one (`action: "drop-repo"`). A brand-new product cannot be saved with a repo: Flo creates it.
 A fleet admin's own product is asked the same. A proof by someone who may only
write does not count for branch protection, which still takes an admin's. The company's answer to who may create repos does
not matter here, because nothing is created or changed, unless the repo is to be protected as well.

**What this rests on.** The portal cannot read GitHub on a factory. The code shows that Flo's answer belongs to this
request; that its author may write to the repo is what Flo's tool found, and Flo passes that on. A Flo who was misled into
making up an answer, and who was told the code, could register a repo wrongly, and registering a repo is what
lets the fleet's other agents work in it, as far as their GitHub Apps are installed there. Her own tools that change a repo ask
GitHub themselves each time. The same trust holds for a brand-new product's repo, where Flo says whether it was
there before.

The products API (`POST /api/products`) follows the same rule and answers with `repoQuestion`. Repos registered before this
stay registered. A portal with no factory has nobody to ask, and registers a repo as it is given: use it for development only.
Flo needs version 0.3.0 of the `onboard-product` skill; with an earlier one no existing repo can be registered until the fleet
installer has run again.

Code: `finishRepoAccess` in `portal/src/setup/factory-flow.ts`. Tests: `portal/test/repo-ownership.test.ts`.

### When a new product's repo already exists (decision, December 27, 2026)

Flo stops before she changes anything in a repo she did not make for this product. The chat, and a link on the product
page (`/ui/setup/product?repo=<id>`), then offer two ways on:

1. **It's ours.** The team proves that it owns the repo. A typed name or claim is not proof.
   - The portal gives the signed-in person a one-time code for this product, this repo and this person. It works for
     24 hours, and a new one replaces it.
   - Someone with admin permission on the repo opens a new issue there with the code in its description. The code holds
     the product's id, so they can see which product they vouch for.
   - The portal wakes Flo with the code's SHA-256 hash, never the code. The tools of the `onboard-product` skill read the
     repo's new issues through Flo's GitHub App, find the one whose code has that hash, and ask GitHub for its author's
     permission on the repo. It counts only when the author is a person with admin permission and the issue was opened in
     time and never edited, because someone who may only write to a repo can edit an admin's issue.
   - The tool's answer holds the code it read. The portal compares it with what it gave out, uses it up, and records the
     repo, who asked, which GitHub login posted it, in which issue and when (`repoOwnership` on the product). Flo knew
     only the hash, so an answer she made up does not match.
   - Every tool that changes a repo makes the same check first, so leaving a step out changes nothing in the repo.
   - Anything else, GitHub not answering included, means not proven, and the repo is left alone. The person is told only
     that, not what is in the repo or who wrote there.
   - After the proof, Flo goes on with the repo as an existing one: no starter workflow, and its default branch is
     protected only if the person also said yes to that.
2. **Use another name.** Only the repo's name changes (`repoName` on the product). The product's name and id stay, and so
   does the board's title, which comes from the product's name. The new name follows GitHub's rule for repo names, must not
   belong to another product in the fleet, and is used from then on for the repo, the board's link, `sdlc.yaml`, what Flo is
   given and every retry. Whether it is free on GitHub is known when Flo creates the repo; if it is taken, she stops again.

A repo that another product in the fleet has claimed is refused before Flo is woken, whatever could be proven about it;
only another name is offered, and the other product is not named.

**Trying again.** Flo marks a repo when she makes it, with the topic `fleet-made-<mark>`. The mark is a random value the
portal keeps for each product and never shows. A repo with this product's mark is hers from an earlier try, and she goes
on with it. A repo with another product's mark, or only the topic `fleet-created`, is not. A product team can start Flo
again itself after a failed run.

The answers go to `POST /portal-api/products/<id>/repo`, with `action` `code`, `check`, `rename`, `other-repo`, `drop-repo`, `retry` or `leave`. Only
the product's own team may use it, never an agent (for the fleet's test product also a fleet admin), and the factory is asked again who the person is. Marks and code hashes
are kept in `repo-ownership.json` in the portal data folder. If that file is lost, Flo treats repos from unfinished tries
as someone else's, and the team proves them or picks another name.

Code: `portal/src/setup/repo-ownership.ts`, `repoCreationRefusal` in `portal/src/admin/schema.ts`, and `_may_change` and
`_prove` in `skills/onboard-product/onboard_product.py`. Tests: `portal/test/repo-ownership.test.ts`.

### Guided setup creates each fleet agent's GitHub App (map demo d8, December 23, 2026)

Each fleet agent gets its own GitHub App, created from a manifest with that agent's minimum permissions; the
app's private key goes straight to the factory's Keymaster, and nobody sees or pastes it. The factory owns the
manifest: it computes each agent's permissions from the skills the agent adopted
(agent-factory, `packages/control-plane/src/github-app-setup.ts`). The Portal never chooses a permission.

1. **The list.** On fleet setup (`/ui/setup`, fleet admin only), **Next: create each agent's GitHub App** (or
   `/ui/setup?apps=1`) lists the six fleet agents with their app on the fleet's GitHub organization
   (`GET /portal-api/github-apps`): **No app yet**, **Not installed**, **Installed** (with its minimum
   permissions), **Missing permissions** or **Not checked yet**, from the same factory reads as the readiness item.
   An agent with no app gets **Create GitHub App for `<agent>`**; an agent whose app is not installed on the
   organization gets **Install `<agent>`'s app on GitHub**.
2. **Create.** The chat posts a form to `POST /ui/setup/github-app/start` (`agent=<role>`). The Portal calls the
   factory's `POST /api/v1/keymaster/agents/<id>/github-app/start` with `{ org }` (the saved GitHub organization)
   as the signed-in fleet admin, with their own factory authorization, plus `permissions`: that agent's minimum
   permissions (`REQUIRED_PERMISSIONS` in `portal/src/github/identities.ts`, the same ones readiness checks). A
   factory that knows the field builds the manifest with exactly these (`metadata: read` added); an older one
   ignores it. Only the portal's own page may start a setup: the browser's `Origin` must be the portal's public
   origin (or, with no `Origin`, `Sec-Fetch-Site: same-origin`), and the body must be the chat's form post
   (`application/x-www-form-urlencoded`), checked before the body is read. It answers with a page that posts the
   factory's manifest, unchanged except for the addresses GitHub returns people to, to the factory's `action` on GitHub. The signed state stays
   in that URL only. `redirect_url` is `<portal public URL>/ui/setup/github-app/callback`, with the base path
   (for example `https://<factory>/fleet/ui/setup/github-app/callback`). `setup_url` is fleet setup (`/ui/setup?apps=1`), where
   GitHub sends the admin after the app is installed. Flo's app also gets `callback_urls` with
   `/ui/setup/github-repo/callback`, for the one GitHub sign-in of product teams ([github-repo-setup.md](github-repo-setup.md)).
3. **Already there.** When the factory answers that the agent already has an app (`github_app_exists`), the
   Portal records the organization for that app (`POST .../github-app/installations` with `{ orgs: [org] }`) and
   sends the admin to the app's install page, where they choose "Only select repositories" and pick the repos.
4. **GitHub's return.** GitHub sends the admin to `/ui/setup/github-app/callback?code&state`. The Portal accepts
   only a state this same session started in the last ten minutes, and only once. It hands `{ code, state }` to the
   factory's `POST /api/v1/keymaster/github-app/conversions`, which converts the code and stores the app id,
   private key and webhook secret in the Keymaster, answering with the app's id, slug and install page only. The
   Portal records the organization for the app and sends the admin to the install page to pick the repos, never all of them. Back on
   fleet setup, the readiness item and the list show the app installed with its permissions met.
5. **Plain words.** A refusal or an error is shown in plain words with a way back to fleet setup, never with an
   internal code or HTTP text. The one-time code and the signed state are never logged, stored or shown; the
   Portal keeps only a hash of the state to match GitHub's return to the session. A person who is not a fleet
   admin is refused, and no GitHub App call reaches the factory for them.
6. **Only GitHub.** The create page and every install page the Portal redirects to, or lists for the browser,
   must be on GitHub's web origin (`https://github.com`, or a GitHub Enterprise Server set with
   `PORTAL_GITHUB_WEB_URL`), with no user name, password or fragment, and the expected path
   (`/organizations/<org>/settings/apps/new` or `/settings/apps/new` carrying only the signed state;
   `/apps/<slug>/installations/new`). Anything else is refused and nothing is sent there.
7. **Not set up.** With no factory, no saved GitHub organization, or no usable public URL for the Portal, nothing
   is started and the chat says why. The public URL must be https (http only on localhost) and, when a base path
   such as `/fleet` is set, end with it.
8. **Known limits.** A started setup is kept in the portal's memory only: a restart, a redeploy or a second
   replica during the GitHub round trip refuses GitHub's return (it fails closed; the app created on GitHub is then
   not stored and is deleted there by hand). GitHub's return carries the one-time code in its query, so a proxy or
   load balancer in front of the portal that logs query strings would record it; the code is single use and bound
   to the person who started.

Tests: `portal/test/github-app-create.test.ts` (fake factory) and the GitHub Apps cases in
`portal/test/fleet-chat.test.ts`.

### Readiness checks the fleet agents and Chuck Finley from the factory (intent, December 21, 2026)

Setup includes the six fleet agents running with LLM access, and Chuck Finley available from the factory house
staff ([ga.md](ga.md), "What setup includes"; gaps 3 and 7). `factory fleet status` without `--verify` already
checks both from the factory without waking any agent ([it/install-path.md](it/install-path.md), "Fleet status").
The Product Portal is the interface used to set up and configure the fleet, but on `main` at `dd30eea` its
readiness list still says "Not checked yet" for both.

Checked on December 21, 2026 at about 3:05 AM MST on `main` at `dd30eea`: the portal was started as it runs,
pointed at a local factory fake, with a separate home folder. The fleet was installed on the fake with
`node fleet/cli.ts`; all six agents (`acme-flow`, `acme-archie`, `acme-cody`, `acme-rev`, `acme-tessa`,
`acme-thanos`) were `SLEEPING` with the approved model `model-economy`, and Chuck Finley was registered as
`finley` named "Chuck Finley". A fleet admin signed in through the fake opened guided setup
(`GET /portal-api/guided-setup`). The readiness list said "Not checked yet: nothing confirms the six fleet
agents are running with LLM access" and "Not checked yet: nothing checks that Chuck Finley is available". The
fake recorded no request from the portal while readiness was read.

The intended behavior, on a portal pointed at a factory, when a fleet admin reads the readiness list:

1. **Fleet agents.** The portal reads the factory's agent list (`GET /api/v1/registry/agents`), each of the six
   agents' models and the factory model catalog (`GET /api/v1/models`), with the signed-in fleet admin's own
   factory authorization. It finds each agent the way it finds Flo and Archie ([flow-handoff.md](flow-handoff.md),
   "Find the installed agent"): the id set by `PORTAL_FLEET_COMPANY`, else the guess from the factory host when it
   is listed, else the one listed agent ending in `-<role>`. It applies the rules of `factory fleet status`
   without `--verify`: an agent is ok when it is listed, in a state that lets it run (`SLEEPING`, `IDLE`,
   `RUNNING`, `WORKING` or `TRAINING`), not retired, and has a model that is approved in the catalog. The item is
   **Ready** when all six are ok. Otherwise it names each agent that is not ok with its result (attention,
   missing or unknown) and the reason. An agent that is not ok makes the item not ready; when the rest are only
   unknown, the item is **Not checked**.
2. **Chuck Finley.** From the same agent list, the portal applies the Finley check of `factory fleet status`:
   `finley` must be house staff (marked `houseStaff: true`, or, when no agent carries the mark, named
   "Chuck Finley") and not in `ERROR` or retired. The item says **Ready** when he is available, not available
   with the reason otherwise, and **Not checked** when the list could not be read.
3. The reads wake, resume or change no agent and make no factory write. A person who is not a fleet admin gets
   no readiness list, as before, so the portal makes none of these reads for them. With no factory configured,
   or when the fleet admin's portal session has no factory authorization, both items stay "Not checked yet",
   saying why.
4. When the factory refuses or cannot answer a read, the item is **Not checked**, never Ready and never
   "missing", and gives the HTTP status. An agent list answer that is not a list is **Not checked**.
5. The signed-in person's factory authorization is never sent to the browser, written or logged. The readiness
   list names agents, states and models, never a token.
6. **Check again** reads the factory again.

On #148, run on December 21, 2026 at about 3:09 AM MST in the same way, with the portal started as it runs from #148:

- With all six agents `SLEEPING` with the approved model, and Chuck Finley registered, the readiness list said
  "Ready: all six fleet agents are set up to run, each with an approved model (Flo acme-flow, Archie acme-archie,
  Cody acme-cody, Rev acme-rev, Tessa acme-tessa, Thanos acme-thanos)" and "Ready: Chuck Finley is available from
  the factory house staff (state PENDING_DEPLOY)". During that read the portal sent the fake eight GET requests:
  the agent list, the model catalog, and each of the six agents' models. None was a write, and no agent was woken.
- With Rev `PAUSED` and Thanos `ERROR`, the agents item said "Not ready: Rev (acme-rev) attention: state PAUSED
  stops it from running; Thanos (acme-thanos) attention: state ERROR stops it from running. The other 4 of six are ok."
- With Cody given no model and Tessa removed, it said "Not ready: Cody (acme-cody) attention: no model; Tessa
  (acme-tessa) missing: not in the factory agent list. The other 4 of six are ok."
- With Chuck Finley `PAUSED`, the Finley item said "Not available: Chuck Finley is registered as house staff but is
  paused. A factory admin resumes him." With Finley removed from the list, it said he is not registered in this factory.
- `GET /portal-api/fleet-settings`, which returns the same readiness list to a fleet admin, reported the same items.

The portal tests add 18 cases for this (`portal/test/factory-readiness.test.ts`); 15 of them fail on `main` at
`dd30eea`. Still open: not yet run against a deployed factory. A state such as `SLEEPING` says an agent can run,
not that it has answered with its model, as for `factory fleet status` without `--verify`.

**#148 is on `main`.** [PR #148](https://github.com/BeerCanLabs/bcl-fleet/pull/148) was merged on December 21, 2026 at 3:24 AM MST (reviewed head `a930f43`, merge commit `2cf54c1`). Since then, on `main`, a portal pointed at a factory checks the six fleet agents and Chuck Finley in the readiness list as described above.

### Setup pages answer within one time limit (December 28, 2026)

Fleet setup asks the factory a dozen things, and Thanos's credentials are checked with the cloud. Each has a time limit of
its own, but one after another they could keep a page waiting for most of a minute.

- **One limit.** Everything a setup page asks, from the start of the request, gets 8 seconds together: the readiness list,
  the organization access check, the GitHub Apps list, the fleet budget and the repo check. What has not answered by then is
  shown as not checked, and the rest as usual. Changes, such as setting the fleet budget, are never cut short.
- **Late answers count.** A read goes on after its page has given up, and the next **Check again** takes its answer.
- **Shared answers.** An answer from the factory is used again for 10 seconds by the same sign-in, so moving between setup
  pages does not ask everything again. A refusal is not kept. **Check again** asks again (`Cache-Control: no-cache`), and a
  change made through the portal drops what was read before it.

Code: `portal/src/setup/shared-reads.ts`. Tests: `portal/test/fast-pages.test.ts`.

### Readiness checks each fleet agent's GitHub App from the factory (intent, December 21, 2026)

Setup includes each fleet agent having GitHub access through a GitHub App specific to that agent, with the
permission levels correct for that agent's job ([ga.md](ga.md), "What setup includes"; gap 4). On a portal
pointed at a factory, guided setup's repo check and the product's green checks already read each fleet agent's
GitHub App installations and permissions from the factory (see "The repo check reads each fleet agent's GitHub App
from the factory" below), and the installer compares each app's permissions with that agent's minimum
([it/install-path.md](it/install-path.md), "The install and status compare each GitHub App's permissions with the
agent's minimum"). The readiness list's item "One GitHub App per fleet agent" does neither.

Checked on December 21, 2026 at about 3:26 AM MST on `main` at `2cf54c1`: the fleet was installed with
`node fleet/cli.ts` on a local factory fake that answers Keymaster in the shapes the real factory returns, and
each of the six agents (`acme-flow`, `acme-archie`, `acme-cody`, `acme-rev`, `acme-tessa`, `acme-thanos`) was given
its GitHub App, installed on `acme/web` with that agent's minimum permissions. The portal was started as it runs,
pointed at the fake, with a separate home folder and a separate data folder, and a fleet admin signed in through
the fake opened guided setup (`GET /portal-api/guided-setup`). The GitHub Apps item said "No per-agent GitHub App
is configured in the portal. Nothing checks yet that each app has the permissions correct for its agent." The
portal read the fake's agent list and models for the agents item, but asked the fake about no GitHub App.

The intended behavior, on a portal pointed at a factory, when a fleet admin reads the readiness list:

1. The portal reads each of the six fleet agents' GitHub App installations from the factory
   (`GET /api/v1/keymaster/agents/<agent id>/github-app/installations`), with the signed-in fleet admin's own
   factory authorization, and finds each agent's id the way the repo check does.
2. For each agent, the app **meets its minimum** when the factory reports it configured and installed for at least
   one owner, and every such installation reports permissions that meet that agent's minimum permissions
   (`portal/src/github/identities.ts`; write satisfies read). The app is **missing permissions** when any such
   installation lacks a minimum permission, which is named as `<permission>:<level>`. The app is **not
   configured** when the factory reports it not configured or with no installation, or answers 404 on the
   installations read while the factory's agent list shows that agent. The app is **unknown** when the factory
   refuses the read or cannot be reached, answers in a shape that is not understood, does not report the
   permissions, answers 404 while the agent is not on the factory's agent list, or the agent cannot be found.
3. The item is **Ready** when all six apps meet their minimum. It is **Not ready** when any app is missing
   permissions or not configured, and names each such agent with the reason. When no app is missing permissions
   or not configured but some are unknown, the item is **Not checked**, and names them with the reason. The item
   does not depend on a product repo: whether each app is installed on a particular repo stays with the repo check.
4. The reads make no factory write and wake no agent. A person who is not a fleet admin gets no readiness list, as
   before. With no factory configured, or when the fleet admin's portal session has no factory authorization, the
   item keeps saying which apps are configured in the portal, but says the factory's GitHub Apps could not be
   checked and why, instead of "Nothing checks yet that each app has the permissions correct for its agent."
5. The signed-in person's factory authorization is never sent to the browser, written or logged. The item names
   agents, permissions and HTTP statuses, never a token.

On #149, run on December 21, 2026 at about 3:29 AM MST in the same way, with the portal started as it runs
from #149:

- With all six apps installed on `acme/web` with that agent's minimum permissions, the GitHub Apps item said
  "Ready: all six fleet agents have a GitHub App with the permissions correct for that agent (Flo acme-flow, Archie
  acme-archie, Cody acme-cody, Rev acme-rev, Tessa acme-tessa, Thanos acme-thanos)." During that readiness read the
  portal read each of the six agents' GitHub App installations once from the fake, with the signed-in fleet admin's
  factory authorization, and made no request other than GET.
- With Thanos's app given `statuses: read` and no `actions`, the item said "Not ready: Thanos (acme-thanos) missing
  permissions: statuses:write, actions:read. The other 5 of six have their minimum permissions."
- With Cody's app removed, it said "Not ready: Cody (acme-cody) not configured: no GitHub App is configured. The
  other 5 of six have their minimum permissions."

The portal tests add 18 cases for this (`portal/test/factory-readiness-github-apps.test.ts`); 17 of them fail on
`main` at `2cf54c1`. Still open: not yet run against a deployed factory. The item does not say whether each app is
installed on a particular product repo; the repo check does that.

## Product setup questions

Product onboarding (`/ui/setup/product`) asks these.

| # | Question | Structured answers | Saves |
|---|---|---|---|
| P1 | Is this an existing product, with code already in GitHub, or a brand-new one? | Buttons: **Existing product**, **Brand-new product**. | product `kind` |
| P2 | What is the product called? | Name field "Product name". Flo then proposes the short ID made from the name (adding a number if taken) and asks **Use "<id>"** to confirm. | product `name`, `productId` |
| P3 | Who is it for? | Buttons: **Our customers**, **Our own staff**, **Our customers and staff**, **Other teams in the company**. Plus **Skip this**. | product `purpose`, as "For our customers." and so on |
| P4 | What kind of product is it? | Buttons: **A website people use**, **A web app with accounts**, **An online store**, **An internal tool**, **An API or service**. Plus **Skip this**. | added to `purpose`, for example "A website people use. For our customers." |
| P5 (existing) | Where does the code live? | List of repos already registered in the portal, each shown once. Plus a name field "Another repository (owner/name)". Flo then checks the repo as today and offers **Check again**, **Change the repo**, **Continue**. | product `repos` |
| P5 (brand-new) | Here is what Flo would create after you save. | Buttons: **Use this plan**, **Use an existing repo instead**. If fleet settings are missing, Flo names them; a fleet admin gets **Set up fleet configuration now**, and everyone gets **Use an existing repo instead**. | planned repo (created by Flo's run after save) |
| P6 | Who is the tech lead? | Buttons only, one per factory identity the portal knows: the signed-in person and everyone who has signed in to the portal. No typed name. Intended (December 20, 2026): on a portal pointed at a factory, people who appear only on earlier product teams are not offered, because an earlier team may hold typed names (such as `pat.po`) that the products API refuses with `team_not_factory_identity`; a recap kept in the same browser session that holds such a name asks who the tech lead is again, and so does a session kept at the product manager question whose kept tech lead is such a name; the recap never offers Save while the tech lead or product manager is not offered. On `main` since [PR #138](https://github.com/BeerCanLabs/bcl-fleet/pull/138) (merged December 20, 2026, 11:26 PM MST), people already on product teams in the portal are no longer offered when the portal is pointed at a factory. With no factory configured, people already on product teams are offered as well. If the person is not listed, they sign in to the portal once and then appear in the list. | product `techLead`, as the factory identity |
| P7 | Who is the product manager? | Same as P6. | product `pm`, as the factory identity |
| P8 | Recap. | Buttons: **Save**, and **Change** for each answer. | registers the product and starts Flo's run, as today |

After **Save**, Flo's run for a brand-new product uses the fleet configuration saved in the chat (GitHub
organization, repo naming rule, visibility, template, base branch, required checks, board naming rule,
columns and board to copy). The portal process uses those saved settings unless a deployment supplies its
own defaults. When the saved backlog tool is **Jira**, the plan says so, and also says that Flo creates a
GitHub Projects board for a brand-new product today; creating a Jira project is not built yet.
Flo's run for a brand-new product then stops with a plain failure saying that creating a Jira project is not
built yet, instead of naming a missing setting.

After **Save**, the chat shows Flo's run in time order and never contradicts itself: while the run is going
it shows the progress text, and when the run has finished it shows the result (or the failure). For an existing product the result says that Flo onboarded <product> on <repo>, not that it is still onboarding it.

The signed-in person's GitHub repositories are not listed yet. Sign-in now identifies a real factory
person, and the portal keeps that person's factory access token with their session on the server (never
sent to the browser), but that token is for the factory API, not for GitHub, and the portal has no GitHub
sign-in of its own. Until then the repository list is the repositories already registered in the portal,
plus the name field.

The factory has a list of its principals (`GET /api/v1/principals`), but only a factory admin with
`grants.manage` can read it, so the portal does not use it for the team member picks. The portal instead
records the factory identity of each person who signs in (the identity only, no token).

### The repo check reads each fleet agent's GitHub App from the factory (intent, December 21, 2026)

GA needs each fleet agent to have its own GitHub App, with the permission levels correct for its job, and the Product Portal is where a product's repo is checked for that. Guided setup's repo check for an existing repo (`POST /portal-api/repo-check`) and the product's green checks (`GET /api/products/:id/checks`) both use the portal's installation inspector. The running portal starts with an inspector that reports every app as not installed (`unconfiguredInspector` in `portal/src/server.ts`), and nothing replaces it when the portal is pointed at a factory.

On `main` at `551dfee`, run on December 21, 2026 at about 2:16 AM MST: the fleet was installed with `node fleet/cli.ts` on a local factory fake that answers Keymaster in the shapes the real factory returns, and each of the six agents (`acme-flow` ... `acme-thanos`) was given its GitHub App, installed on `acme/web` with that agent's permissions. The portal was then started as it runs (`node portal/src/server.ts`) with `PORTAL_FACTORY_URL` set to the fake, a separate home folder and a separate data folder, and a person signed in through the fake's factory sign-in. `POST /portal-api/repo-check` for `acme/web` answered `verdict: "unreachable"` with all six apps `not-installed`, and the fake recorded no read of any GitHub App installations during the check. So on a portal pointed at a factory, the repo check can never show a green check, even when every fleet app is installed with the right permissions.

The intended behavior, on a portal pointed at a factory:

1. The repo check and the product's green checks ask the factory, with the signed-in person's own factory authorization (kept on the server for the portal session, as for starting Flo and Archie), where each fleet agent's GitHub App is installed: `GET /api/v1/keymaster/agents/<agent id>/github-app/installations`. The factory built this read for the fleet installer and the Product Portal (BeerCanLabs/agent-factory `docs/design/fleet-installer-factory-contract.md`); it needs `credentials.agent.read`, and it answers names only, never a key.
2. The portal finds each fleet agent's id the same way it finds the installed Flo and Archie: an explicit `PORTAL_FLEET_COMPANY`, else the factory's agent list (`GET /api/v1/registry/agents`), else the company guessed from the factory host. Each role is matched by its id ending, for example `-flow` for Flo and `-rev` for Rev.
3. For each of the six agents, the app is installed on the repo when the factory reports the app configured and an owner whose installation is installed lists the repo (GitHub owner and repo names are compared without regard to case), or whose installation covers all repositories (`repositorySelection: "all"`) and is not truncated. The app is validated when it is installed on the repo and its permissions meet that agent's minimum permissions (`portal/src/github/identities.ts`); write satisfies read. An app installed on the repo without a minimum permission is `failed`, with the missing permissions named. An app the factory reports as not configured, or not installed on the repo, is `not-installed`.
4. When the factory does not report the app's permissions, the app is not validated; it is `failed` with the reason that its permissions could not be read.
5. When the factory refuses the read (HTTP 401 or 403, for example because the signed-in person does not have `credentials.agent.read`), the agent cannot be found, or the factory cannot be reached, that app is `failed` with a reason saying the check could not confirm it. The repo check then says it couldn't confirm the fleet's apps can work in the repo (`verdict: "unknown"`), and never says the apps are not installed. Nothing is reported as validated unless the factory said so.
Review of #146 (December 21, 2026): at `d00b406`, when `PORTAL_FLEET_COMPANY` was set, or the agent was picked from the agent list, and the factory answered HTTP 404 for that agent's GitHub App installations, the app was reported `not-installed`. The factory answers 404 on that read when the agent does not exist, so with `PORTAL_FLEET_COMPANY` set to a company whose agents are not on the factory (for example `beercanlabs` on the deployed factory, whose agents are `archie`, `beercanlabs-coder`, `beercanlabs-conductor`, `beercanlabs-pr-reviewer` and `beercanlabs-ops-leader`), the repo check said the apps were not installed. After the review fix, a 404 on the installations read is `not-installed` only when the factory's agent list shows that agent; when the agent is not on the list, or the list cannot be read, the app is `failed` as could not confirm, and the repo check gives `unknown`.
6. Install links come from the factory's answer (`installUrl` for each app) when the portal has no app list of its own.
7. The signed-in person's factory authorization is never sent to the browser, written or logged. With no factory configured, or when a test supplies its own inspector, the check behaves as before.

On #146, run on December 21, 2026 at about 2:22 AM MST in the same way: guided setup's repo check for `acme/web` answered `verdict: "ok"` ("All of the fleet's apps can work in it") with all six apps `validated`. During the check the portal read the fake's agent list once and each of the six agents' GitHub App installations once, with the signed-in person's factory authorization, which was not sent to the browser. The portal tests add 11 cases for this (`portal/test/factory-github-apps.test.ts`): all six apps validated; the installed company different from the factory host label; `PORTAL_FLEET_COMPANY` set; an app not on the repo, with the install link from the factory; an app missing a minimum permission; an installation on all repositories and repo names in another case; the factory refusing the read with HTTP 403, which gives `unknown`; permissions not reported; the older answer shape; the product's green checks; and an inspector passed in, which is kept. 10 of them fail on `main` at `551dfee`. Before this change, when the repo was not public and no app was validated, the repo check said it couldn't reach the repo even when an app's check could not be confirmed; now a check that could not be confirmed gives `unknown` first. Still open: not yet run against a deployed factory.

**#146 is on `main`.** [PR #146](https://github.com/BeerCanLabs/bcl-fleet/pull/146) was merged on December 21, 2026 at 2:37 AM MST (reviewed head `cde1b69`, merge commit `6bfc7c3`). Since then, on `main`, a portal pointed at a factory reads each fleet agent's GitHub App installations and permissions from the factory as described above, and a 404 on the installations read is `not-installed` only when the factory's agent list shows that agent.


### The old registration form at `/` gives way to guided setup (intent, December 21, 2026)

Flo's robot chat at `/ui/setup` is the only place to set up a product, and the tech lead and product manager are only
ever picked from factory identities, never typed ("Principles" above). `/ui/register` already sends a signed-in person to
`/ui/setup`. The older registration form at `/` ("Register a product") is still served, though, with typed fields for the
product name, the repo, the tech lead and the product manager.

Checked on December 21, 2026 at about 4:10 AM MST on `main` at `45f312e`: the portal was started as it runs, pointed at a
local factory fake, with a separate data folder. A person signed in through the fake opened `/` and got HTTP 200 with the
page "Register a product" and four typed fields (`name`, `repos`, `techLead`, `pm`); a person not signed in also got
HTTP 200 with that form. `/ui/register` answered 303 to `/ui/setup`. The form's own page links "Register" and the
wordmark to `/`, the products list links its wordmark to `/`, and the quality settings page links "Register a product" to
`/`. The form posts to `POST /api/products`: with the typed tech lead `pat.po` it was refused (HTTP 400
`team_not_factory_identity`), and with `user:pat.po` typed for both the tech lead and the product manager it registered
the product (HTTP 201), outside guided setup and without its repo check. That 201 came because `user:pat.po` was the
person signed in to that portal: the portal counts the signed-in person as a known factory identity. Checked again on
December 21, 2026 at about 4:26 AM MST on `main` at `2452014`, signed in as `user:admin`: `user:pat.po` for both was
refused (HTTP 400 `team_not_factory_identity`), because `user:pat.po` had not signed in to that portal, and
`user:admin` for both registered the product (HTTP 201). Signed in as `user:pat.po`, `user:pat.po` for both got 201.

The intended behavior, on a portal pointed at a factory:

1. `GET /` sends the person to guided setup: a signed-in person gets 303 to `/ui/setup`, and a person not signed in gets
   the sign-in page that returns to `/ui/setup` after sign-in, as `/ui/setup` itself does. The old form is not served.
2. Links that led to the old form lead to guided setup instead: the wordmark and "Register" in the portal's page header,
   and "Register a product" on the quality settings page.
3. `POST /api/products` is unchanged, so scripts and tests that register through the API keep working.
4. When no factory is configured (local development and tests, where the typed-name sign-in stub may be on), `/` still
   serves the old form, as before.

On #151 (on `main` since December 21, 2026, 4:25 AM MST), run on December 21, 2026 at about 4:11 AM MST in the same way: a person signed in through the fake who opened `/` got
HTTP 303 to `/ui/setup`, and guided setup opened (HTTP 200) without the old form; a person not signed in got HTTP 401 with the same
sign-in page `/ui/setup` gives, which returns to `/ui/setup` after sign-in. The products list linked its wordmark to `/ui/setup`, and
the quality settings page linked "Register a product" to `/ui/setup`. `POST /api/products` behaved as on `main`: HTTP 400
`team_not_factory_identity` for the typed tech lead `pat.po`, HTTP 201 for `user:pat.po` (the signed-in person in that run), and HTTP 401 when nobody is signed in. With
no factory configured, `/` still served the old form (HTTP 200), and its links still pointed at `/`. The portal tests add 5 cases; 3 of
them fail on `main` at `45f312e`, and so does the updated #137 test for the old form.

### A malformed path or a body that is not JSON gets a 4xx, not a server error (intent, December 21, 2026)

The review of #151 found two requests that the portal answers with a server error (HTTP 500), on `main` before and after
#151. Checked on December 21, 2026 at about 4:26 AM MST on `main` at `2452014`, with the portal started as it runs and
pointed at a local factory fake, signed in through the fake as `user:admin`:

- `GET //` answered HTTP 500 `{"error":"ERR_INVALID_URL","errors":["Invalid URL"]}`. So did `GET ///` and a path that is a
  slash followed by a backslash. The portal reads the request path with `new URL(req.url, ...)`, which cannot parse a
  path that is only slashes or starts with a slash and a backslash. `GET //ui/setup` and `GET /nope` answered the normal
  404 `{"error":"not_found"}`.
- `POST /api/products` with a form-encoded body (`application/x-www-form-urlencoded`, as an HTML form without JavaScript
  would send) answered HTTP 500 `{"error":"error"}` with a JSON parse message. So did a body that is malformed JSON, and a
  form-encoded `POST /portal-api/products`. The products routes read every body as JSON.

The intended behavior:

1. A request whose path the portal cannot parse, such as `//`, `///` or a slash followed by a backslash, gets the same
   404 not-found answer as any other unknown path, never a server error.
2. A body that is not valid JSON on a route that reads JSON, such as a form-encoded or malformed body, is refused with
   HTTP 400 and a clear message that the request body must be JSON, never a server error. A valid JSON body behaves as
   before, and routes that read form bodies on purpose (the development sign-in form and a PRD sent as a form) keep
   reading them.

On #152, run on December 21, 2026 at about 4:28 AM MST in the same way: `GET //`, `GET ///` and a slash followed by a
backslash answered HTTP 404 `{"error":"not_found"}`, the same answer as `GET /nope`, and the portal answered later requests
normally. `POST /api/products` with a form-encoded body, and with malformed JSON, answered HTTP 400
`{"error":"invalid_json","errors":["the request body must be JSON"]}`, and so did a form-encoded `POST /portal-api/products`.
A valid JSON body still registered the product (HTTP 201), and an empty body still got the registration validation error.
The portal tests add 7 cases; 6 of them fail on `main` at `2452014`.

Review of #152 (December 21, 2026, about 4:38 AM MST): the development sign-in route `POST /auth/login`, which exists only when no factory is configured and the development typed sign-in is on, also reads a body sent as `application/json`, with its own `JSON.parse` rather than the shared JSON body reader. On #152 at `9aa5304`, with the portal started as it runs and no factory configured, a malformed JSON body sent to `POST /auth/login` still answered HTTP 500 `{"error":"error"}` with a JSON parse message, the same as on `main` at `2452014`. Intent item 2 above covers every route that reads JSON, so such a body on `POST /auth/login` gets the same HTTP 400 `invalid_json` ("the request body must be JSON"). The development sign-in form (a form-encoded body) and a valid JSON sign-in keep working as before.

After the review fix, run on December 21, 2026 at about 4:38 AM MST in the same way: a malformed JSON body on `POST /auth/login` answered HTTP 400 `{"error":"invalid_json","errors":["the request body must be JSON"]}`; the development sign-in form and a valid JSON sign-in still answered HTTP 303. The portal tests add 1 more case, which fails at `9aa5304`.

On `main` since [PR #152](https://github.com/BeerCanLabs/bcl-fleet/pull/152), merged on December 21, 2026 at 4:42 AM MST.

## JSON null, a JSON array where an object is expected, or a body over the limit gets a 4xx, not a server error

The review of #152 found more bodies that still get a server error, the same on `main`. Checked on December 21, 2026 at
about 4:44 AM MST on `main` at `f1ca4dd`, with the portal started locally against a local factory fake, signed in through
the fake as `user:admin`:

- A body of JSON `null` is valid JSON, but it answered HTTP 500 `{"error":"error"}` with "Cannot read properties of null"
  on `POST /api/products`, `POST /portal-api/products`, `POST /api/small-work`, `PUT /api/start-state/x`,
  `POST /portal-api/repo-check`, `POST /portal-api/products/<id>/prd` (also as a PRD sent as JSON), `POST /api/qa/gate`,
  `POST /api/runs/start`, `POST /api/runs/finish`, `PUT /api/products/<id>/team`, `POST /api/products/<id>/items`,
  `POST /api/products/<id>/grooming/propose`, `PUT /api/products/<id>/config`, `POST /api/products/<id>/review-rounds`
  and `POST /api/products/<id>/ready`. On a portal started with no factory and the development typed sign-in on, a JSON
  `null` sent to `POST /auth/login` as JSON answered HTTP 500 the same way.
- A JSON array sent to `PUT /api/products/<id>/config` answered HTTP 500 "Cannot read properties of undefined (reading
  'dial')".
- A body over the portal's 512 KB limit answered HTTP 500 `{"error":"error","errors":["body too large"]}`, and a
  malformed body that large dropped the connection (`ECONNRESET`) with no answer.

The intended behavior:

1. A body of JSON `null` on a route that reads a JSON object is refused with HTTP 400 and a clear message that the
   request body must be a JSON object, never a server error.
2. A JSON array on a route that expects a JSON object, such as `PUT /api/products/<id>/config`, is refused with HTTP 400
   and the same clear message, never a server error.
3. A body over the portal's body limit is refused with HTTP 413 and a clear message that the request body is too large,
   never a server error, and the connection is not dropped before the answer if that can be avoided.
4. An empty body, which the routes read as an empty object, valid JSON bodies, and form bodies on routes that read forms
   on purpose keep working as before.

On #153, run on December 21, 2026 at about 4:46 AM MST in the same way: JSON `null` answered HTTP 400 `{"error":"body_not_object","errors":["the request body must be a JSON object"]}` on all of those routes, including the development sign-in route sent as JSON; a JSON array sent to `PUT /api/products/<id>/config` answered the same 400. A JSON array is now refused with that 400 on every route that reads a JSON object, including routes that already refused it with another 400 (for example a JSON array on `POST /api/products` answered 400 `registration_invalid` "unknown field 0" before), and on `POST /api/products/<id>/review-rounds` and `POST /api/products/<id>/ready`, which read optional fields and had answered 201 and 200 to a JSON array. JSON `null` is also refused with that 400 on `PUT /api/admin/settings` and `PUT /portal-api/fleet-settings`, which had read `null` as an empty settings object and answered 200, saving empty settings. A body over the 512 KB limit, valid or malformed JSON, answered HTTP 413 `{"error":"body_too_large","errors":["the request body is too large (limit 512 KB)"]}`, and the next request on the same connection was answered normally, where on `main` a later request on that connection could fail with `ECONNRESET`. A valid JSON registration still answered 201, an empty body still got the registration validation error, valid settings and config saves still answered as before, and the development sign-in form and a valid JSON sign-in still answered 303. The portal tests add 8 cases; 7 of them fail on `main` at `f1ca4dd`.

On `main` since [PR #153](https://github.com/BeerCanLabs/bcl-fleet/pull/153), merged on December 21, 2026 at 5:22 AM MST (reviewed head `4da7671`, merge commit `99808a5`).

## A JSON string, number or boolean on a route that reads a JSON object gets a 4xx, not a server error

The review of #153 found that a primitive JSON value, which is valid JSON but not an object, still gets a server error on
`main`. Checked on December 21, 2026 at about 5:25 AM MST on `main` at `99808a5`, with the portal started locally against a
local factory fake, signed in through the fake as `user:admin`:

- A JSON string (`"str"`, or the empty string `""`), a JSON number (`42`, `0`, `-1.5`, `1e3`), JSON `true` or JSON `false`
  sent as the body of `PUT /api/products/<id>/config` answered HTTP 500 `{"error":"error"}` with "Cannot use 'in' operator
  to search for 'sprint' in str" (or `in 42`, `in true`, `in false`, and so on). This was the only route that answered a
  primitive JSON body with 500.
- The other routes that read a JSON object answered these primitive bodies with another 400: `POST /api/products` and
  `POST /portal-api/products` (`registration_invalid`), `POST /api/small-work` (`request_invalid`), `PUT /api/start-state/<id>`
  (`start_state_invalid`), `PUT /portal-api/fleet-settings` and `PUT /api/admin/settings` (`settings_invalid`, "settings must
  be an object"), `PUT /portal-api/thanos-environments/<id>` (`environment_invalid`), `POST /portal-api/repo-check`
  (`validation_failed`), `POST /portal-api/products/<id>/prd` (`prd_required`), `POST /api/qa/gate` (`qa_result_invalid`),
  `POST /api/runs/start` and `POST /api/runs/finish` (`run_invalid`), `PUT /api/products/<id>/team` (`registration_invalid`),
  `POST /api/products/<id>/items` (`item_invalid`) and `POST /api/products/<id>/grooming/propose` (`prd_invalid`).
  `POST /api/small-work/<id>/size-check` answered 404 for an unknown request before reading the body.
- `POST /api/products/<id>/review-rounds` and `POST /api/products/<id>/ready`, which read optional fields, answered 201 and
  200 to a primitive JSON body, the same as they had answered a JSON array before #153.
- On a portal started with no factory and the development typed sign-in on, a primitive JSON body sent to `POST /auth/login`
  as JSON answered HTTP 400 `validation_failed` ("principal is required").

The intended behavior:

1. On a route that reads a JSON object, a JSON string, number or boolean body is refused with a 4xx, not a 500: the same
   HTTP 400 `body_not_object` ("the request body must be a JSON object") that JSON `null` and a JSON array get since #153,
   on every route that reads a JSON object, including routes that already refuse it with another 400.
2. An empty body, which the routes read as an empty object, `{}`, valid JSON bodies, and form bodies on routes that read
   forms on purpose keep working as before.

On #154, run on December 21, 2026 at about 5:40 AM MST in the same way: a JSON string (`"str"`, `""`), a JSON number
(`42`, `0`, `-1.5`, `1e3`), JSON `true` and JSON `false` sent to `PUT /api/products/<id>/config` answered HTTP 400
`{"error":"body_not_object","errors":["the request body must be a JSON object"]}`, where `main` answered 500. The same 400 is
now the answer to a primitive JSON body on every route that reads a JSON object listed above, including the routes that had
refused it with another 400, and on `POST /api/products/<id>/review-rounds` and `POST /api/products/<id>/ready`, which had
answered 201 and 200. `POST /api/small-work/<id>/size-check` for an unknown request now answers that 400 to a primitive body,
where it had answered 404 before reading the body, as it already did for JSON `null` and a JSON array since #153. The
development sign-in route `POST /auth/login` sent as JSON now answers that 400 to a primitive body, where it had answered 400
`validation_failed` ("principal is required"). An empty body and `{}` on the config route still answered 200, valid
registration still answered 201, valid settings saves still answered 200, the PRD form and the development sign-in form still
answered as before, and a valid JSON sign-in still answered 303. JSON `null`, a JSON array and bodies over the limit keep the
#153 answers. The portal tests add 7 cases; 5 of them fail on `main` at `99808a5`.

## Fleet admin check

The portal decides who is a fleet admin with its `isAdmin` check. The routes themselves refuse unsigned
requests (401) and refuse a signed-in person the check rejects (403). On a portal pointed at a factory
(`PORTAL_FACTORY_URL`), the portal process no longer uses the stub: a fleet admin is a factory admin, or a
person named in `PORTAL_FLEET_ADMINS`, as described below. Only when no factory is configured (local
development) does the portal process keep the stub that treats every signed-in person as a fleet admin.

**A fleet admin is a factory admin (intent, December 20, 2026).** Fleet configuration decides how the fleet
works for every product, so the portal should treat as a fleet admin only a person the factory itself treats
as an admin, not everyone who can sign in. On a portal pointed at a factory (`PORTAL_FACTORY_URL`):

- The portal asks the factory who the signed-in person is with `GET /api/v1/whoami`, using that person's own
  factory authorization kept on the server for the session. The read wakes no agent and changes nothing on
  the factory.
- The person is a fleet admin when the factory's answer gives them the privilege `registry.register` in
  `privileges.fleet`. On the factory, `registry.register` (registering an agent) is held only by the `admin`
  role. When the answer has no `privileges` list, the person is a fleet admin when `roles` includes `admin`.
- The deployment can instead name the fleet admins itself with `PORTAL_FLEET_ADMINS`, a comma-separated list
  of factory identities (for example `user:dale.sackrider`). When it is set, only those identities are fleet
  admins, compared exactly with the signed-in person's identity, and the factory is not asked.
- The check fails closed. If the session has no factory authorization, the factory cannot be reached, refuses
  the read, or answers in a shape that is not a whoami answer, the person is not a fleet admin.
  So during a factory outage a fleet admin who opens `/ui/setup` is sent to product onboarding, on purpose, until
  the factory answers again.
- Where that is why something is refused, the answer says so: 503 `identity_not_confirmed` when the factory could not say,
  such as while it restarts, and 401 when it does not accept the person's sign-in any more. 403 only when it said no.
- The factory keeps sign-ins through a restart or an update. A renewal that gets no clear answer ends nothing and is tried
  again with the next request, so the person does not sign in again and does not approve their AI again.
- An expired factory authorization is refreshed once, the same way the Flo and Archie calls refresh it.
- The answer is kept for that portal session for 60 seconds, so a page and its API calls do not ask the
  factory again and again. A change to the person's factory role takes effect within a minute.
- A person who is not a fleet admin is still signed in: they register products, review maps and tell Flo to
  go as their team role allows. They are not offered fleet configuration, and the fleet configuration routes
  refuse them with 403.

When no factory is configured (local development, and the development typed-name sign-in), the portal keeps
the stub, so every signed-in person is a fleet admin there. Tests that pass their own `isAdmin` check keep it.

**Built on `main` since [PR #132](https://github.com/BeerCanLabs/bcl-fleet/pull/132) (merged December 20, 2026, 8:02 PM MST).** The check is in
`portal/src/admin/fleet-admin.ts`. The portal process (`portal/src/server.ts`) uses it when `PORTAL_FACTORY_URL`
is set and no `isAdmin` check is passed in; without `PORTAL_FACTORY_URL` it keeps the stub. Run on December 20,
2026 at about 7:30 PM MST: the portal ran as its own process pointed at a local factory fake on `127.0.0.1`,
and two people signed in through the fake's factory sign-in: `user:pat.po`, whose whoami answer has role
`operator` and no `registry.register`, and `user:ada.admin`, whose answer has role `admin` and
`registry.register`. On `main` at `fe18e97`, `user:pat.po` got `isAdmin: true` from `/portal-api/guided-setup`
with the fleet settings, and 200 from reading the fleet settings and 303 from `/ui/admin/settings`. On this
branch, `user:pat.po` got `isAdmin: false` with no fleet settings, and 403 from reading and saving the fleet
settings, `/api/admin/settings` and `/ui/admin/settings`, while the products list still opened (200).
`user:ada.admin` got `isAdmin: true`, the fleet settings, and could read and save them. The fake logged only
whoami reads and no wake. Not yet run on a deployed factory.


## Thanos environment questions for a product

Thanos needs cloud credentials and an identified environment where he can create cloud infrastructure, and
that environment can be per product ([ga.md](ga.md), "What setup includes";
[thanos-environments.md](thanos-environments.md)). Guided setup asks for it with structured answers only, in
Flo's chat on product onboarding (`/ui/setup/product`), when a product is registered, or for a product
already registered from fleet setup's readiness list (**Set up Thanos's environment for a product**). The answers are written to the same per-product environment record
that `node thanos/cli.ts env set` writes, so Thanos's commands and the portal read one record.

After **Save** on a product (P8), once the chat has shown Flo's status for the run it started (started, running, finished or failed), the chat continues for a fleet admin. It does not wait for Flo's run to finish:

| # | Question | Structured answers | Saves |
|---|---|---|---|
| E1 | Where should Thanos create the cloud infrastructure for <product>? | Buttons: **The fleet default: <cloud> / <region> / <environment>** (only when the fleet default names an AWS or Google Cloud cloud, a region and an environment), **Choose this product's cloud, region and environment**, **Set up later**. | nothing yet |
| E2 (choose) | Which cloud should Thanos use for <product>? | Buttons: **AWS**, **Google Cloud (GCP)**. | environment `cloud` |
| E3 (choose) | Which region should Thanos use for <product>? | Buttons with the common regions for the chosen cloud, as in F3, plus a name field "Another region". | environment `region` |
| E4 (choose) | What is the environment name for <product>? | Buttons: **devspace**, **dev**, **test**, **staging**, **prod**, plus a name field "Another environment name". | environment `environment` |
| E5 | Which <AWS account / Google Cloud project> should Thanos create <product>'s infrastructure in? | A name field "AWS account ID" (12 digits) or "Google Cloud project ID", for that one name only. | environment `account` |
| E5b (GCP) | What is the number of the Google Cloud project? Google asks for it when one of Thanos's CI jobs signs in. | A name field "Project number", or **Leave it out**. When another product already uses this project, the portal takes the number from there. | environment `projectNumber` |
| E6 | Which credential should Thanos use for <cloud>? Only a reference is stored, never the credential itself. | Buttons for the reference forms of that cloud: AWS **Keymaster secret for Thanos**, **Default AWS credentials where Thanos runs**, **A named AWS profile**, **AWS keys in environment variables with a prefix**; GCP **Keymaster secret for Thanos**, **Default Google credentials where Thanos runs**, **A named gcloud account**, **A service account key file named by an environment variable prefix**. A choice that needs a name shows a name field for that one name: "Keymaster secret name", "AWS profile name", "gcloud account", or "Environment variable prefix". | environment `credentialRef` (`keymaster:thanos/<name>`, `aws-default`, `aws-profile:<name>`, `gcp-default`, `gcp-account:<name>`, `env:<PREFIX>`) |
| E7 (AWS) | Which addresses may reach <product> on AWS? | A name field "Allowed addresses, separated by commas", or **I'll give them later**. No address is suggested. | environment `allowedFrom` |
| E8 | Should the database of <product> be protected from loss? With a plain warning: protected or not, pull requests deployed to this environment run against this database, so their code can change or delete what is in it. | Buttons: **Yes, protect the data**, **No, it can be removed with its data**. No answer is suggested or marked. | environment `protectData` |
| E9 (AWS, data protected) | Which domain name should people open for <product>? With its data protected it answers HTTPS only. | A name field "Domain name and hosted zone id, separated by a comma", or **I'll give them later**. | environment `domain`, `hostedZone` |
| E10 | Recap of the environment. | Buttons: **Save environment**, **Change** for each answer, **Set up later**. | writes the environment record |

Rules:

- A signed-in person who is not a fleet admin is not asked these questions; the chat says a fleet admin sets up
  Thanos's environment for the product.
- **Set up later** records nothing and says that Thanos cannot create infrastructure for the product until an
  environment is recorded. Readiness then shows **Not configured** for that product.
- The account or project and any credential name are names. Every other answer is a button.
- The record holds names and a credential reference only. If any answer looks like a secret (an AWS key id, a
  private key, a token, a URL with a password), the save is refused, the chat says a secret-shaped value was
  refused, and the value is not repeated, stored or logged. A reference that belongs to the other cloud, or is
  not a recognised reference form, is refused with the accepted forms.
- If Thanos has already created infrastructure for the product, changing its cloud, account, region or environment name
  is refused until that infrastructure is destroyed, as `env set` refuses it.
- The local cloud fake (`local`) is for testing Thanos himself and is never offered in the chat.
- When the fleet has not said yes to **Let Thanos create and deploy** (F7), the chat says after the save that Thanos creates
  and deploys nothing yet, with a link to fleet setup.

When a product is saved, the chat shows whether an environment is recorded for it, so a fleet admin can see
that Thanos has somewhere to create infrastructure.

### How readiness reports Thanos and Tessa

The readiness list uses the real checks, never a fixed "Not checked yet":

- **Thanos cloud credentials and environment.** For the fleet's test product (see "The fleet's test product" above),
  the portal runs the same check as `node thanos/cli.ts readiness --product fleet-test-product`, except that it goes by Thanos's
  reports for a `keymaster:` credential, which only his own runs get ([thanos-environments.md](thanos-environments.md), section 7). With no test product
  the item is **Not configured** and says it has not been created yet. The per-product check below still works for
  any list of products (`thanosAndTessaReadiness`): for every product it is given, the portal runs the
  same check as `node thanos/cli.ts readiness --product <product>`. Each product is listed with its state and
  reason, each starting with that product's own state (for example `notes-site: Not checked: ...`). The item's own state is **Not configured** when no product is registered or some registered product has
  no environment recorded; otherwise the worst state among the products: **Not reachable** before
  **Not checked** before **Ready**. It is **Ready** only when every registered product has an environment
  recorded, its credential reference resolves and the cloud accepts it.
- **Tessa Playwright and test infrastructure.** The portal reads Tessa's recorded setup state in the same state
  directory. **Ready** when her setup ran and the browser launches; **Not set up** when it has not run or the
  browser does not launch, with the reason; **Not checked** when the recorded state cannot be read. It also says,
  for each product, whether a test environment deployed by Thanos is recorded.
- Nothing is reported **Ready** unless its check ran and passed. A check that fails to run is **Not checked**,
  with the reason.

The state directory is `BCL_FLEET_STATE_DIR`, the same variable Thanos's and Tessa's commands use (default
`.bcl-fleet-state/`), so the portal, Thanos and Tessa share the environment records, deployment records and
Tessa's setup state.

On `main` since [PR #154](https://github.com/BeerCanLabs/bcl-fleet/pull/154), merged on December 21, 2026 at 6:04 AM MST (reviewed head `b581a97`, merge commit `68e47f5`).

## A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error

After #154, some requests still get a server error on `main`. Checked on December 21, 2026 at about 6:07 AM MST on `main` at `68e47f5`, with the
portal started as it runs and pointed at a local factory fake, signed in through the fake as `user:admin`, with a product `probe-one` registered on
repo `acme/probe`:

- A request that carries a `portal_session` cookie whose value is not valid percent-encoding answered HTTP 500
  `{"error":"error","errors":["URI malformed"]}` on every route tried: `GET /api/fleet` (`portal_session=%E0%A4%A`), guided setup `GET /ui/setup`
  (`%ZZ`), `GET /portal-api/guided-setup` (`%`), and `GET /` (`%C3%28`). The portal reads the session cookie with `decodeURIComponent`, which throws
  on such a value, before the route runs. With no factory configured, the same cookie also answered 500 on `GET /api/fleet` and `GET /ui/setup`.
  The portal only ever sets this cookie to a session id (a UUID), which needs no percent-encoding, so such a value was never set by the portal.
  A person whose browser holds such a cookie cannot open guided setup or sign in until the cookie is cleared.
- The sign-in callback `GET /auth/callback?code=abc&state=xyz` with a `portal_login` cookie of `%E0%A4%A` answered HTTP 500 the same way, where the
  same callback with a `portal_login` cookie of `abc` answered HTTP 303.
- A path segment that a route decodes with `decodeURIComponent`, when the segment is not valid percent-encoding, answered HTTP 500 "URI malformed":
  `GET /api/repos/%E0%A4%A/x`, `GET /api/repos/acme/%ZZ`, `GET /portal-api/thanos-environments/%E0%A4%A`, `PUT /portal-api/thanos-environments/%ZZ`
  and `PUT /api/admin/products/%E0%A4%A/team-repair`. An unknown but well-formed id on those routes answered 404 (`repo_not_registered` or
  `product_not_found`). Routes that do not decode the segment, such as `GET /api/products/%E0%A4%A`, answered 404.

The intended behavior:

1. A `portal_session` cookie whose value is not valid percent-encoding is treated as no session: the request is answered as it would be with no
   session cookie (the sign-in page, a redirect to sign-in, or HTTP 401), never a server error. A valid session cookie still signs the person in.
2. A `portal_login` cookie whose value is not valid percent-encoding is treated as no login cookie: the sign-in callback answers as it would with
   no login cookie, never a server error.
3. A path segment that a route decodes, when the segment is not valid percent-encoding, is kept as written, so the route gives the answer it
   gives for an id it does not know (404 `repo_not_registered` or `product_not_found` on the routes above), never a server error.
4. Valid percent-encoding in a cookie or path segment, valid session and login cookies, and every other request keep working as before.

On `main` since [PR #155](https://github.com/BeerCanLabs/bcl-fleet/pull/155), merged on December 21, 2026 at 6:22 AM MST (reviewed head `81645e5`,
merge commit `fccf6cb`). On the #155 branch, run on December 21, 2026 at about 6:10 AM MST in the same way: a request carrying `portal_session=%E0%A4%A`, `%ZZ`, `%` or `%C3%28`
was answered as with no session cookie: `GET /api/fleet` answered 200 (that route needed no sign-in then; it needs one since the fleet setup and product onboarding split), `GET /ui/setup` and `GET /` answered 401 with the
sign-in page, and `GET /portal-api/guided-setup` answered 401 `unauthorized` ("sign in required"), where `main` before #155 answered 500. With no
factory configured, the same cookie was also answered as with no session cookie: `GET /ui/setup` answered 401 with the sign-in page, and `GET /`
answered 200 with the old registration form, which is what `GET /` returns there with no cookie, where `main` before #155 answered 500. A valid session cookie still opened `GET /ui/setup` (200). `GET /auth/callback?code=abc&state=xyz` with `portal_login=%E0%A4%A`
answered 303, the same as with `portal_login=abc`, and a real factory sign-in still completed. `GET /api/repos/%E0%A4%A/x` and `GET /api/repos/acme/%ZZ`
answered 404 `repo_not_registered`; `GET /portal-api/thanos-environments/%E0%A4%A`, `PUT /portal-api/thanos-environments/%ZZ` and
`PUT /api/admin/products/%E0%A4%A/team-repair` answered 404 `product_not_found`, the same as an unknown product id. With the cost module on,
`GET /api/cost-centers/%E0%A4%A/charges` answered 200 with no charges, listing the cost center as written, and
`POST /api/products/probe-one/costs/%E0%A4%A/approve` answered 400 `run_invalid` ("runId is required"), where `main` answered 500 to both.
Without sign-in, the Thanos environment and team-repair routes still answered 401 before reading the product id, as before. Valid percent-encoding is
still decoded: `GET /api/repos/acme/pro%62e` and `GET /api/repos/%61cme/probe` answered 200 for `acme/probe`, and
`GET /portal-api/thanos-environments/probe%2Done` answered 200. The portal tests add 9 cases; 8 of them fail on `main` at `68e47f5`.

## A path with malformed percent-encoding on Tessa's preview server gets a normal answer, not a crash

After #155, one more request can still stop a server. Checked on December 21, 2026 at about 6:24 AM MST on `main` at `fccf6cb`, with Tessa's small
QA preview server started as `qa/README.md` shows it, `node qa/src/preview.ts fixtures/preview 4173` (a local static server for fixtures and demos,
`qa/src/preview.ts`):

- `GET /` and `GET /index.html` answered 200, and `GET /nope.html` answered 404 `not found`.
- `GET /%ZZ` got no answer: the connection was reset, and the preview server process stopped with exit code 1 and
  `URIError: URI malformed`, thrown by `decodeURIComponent(url.pathname)`. The next `GET /` was refused (connection refused), because the server was
  gone. `GET /index%ZZ.html`, `GET /a/b/%` and `GET /%E0%A4%A` did the same.
- The preview server runs in the same process as Tessa's demo (`node qa/src/demo.ts`) and as the QA tests that start it with `startPreview`, so one
  such request stops that whole run. A browser or a link checker can send such a path by accident.

The intended behavior:

1. A request whose path is not valid percent-encoding gets the preview server's usual answer for a file it does not have, HTTP 404 `not found`,
   never a crash: the server keeps running and answers the next request.
2. The path is kept as written when it is not valid percent-encoding, so it is looked up as a file name as written.
3. Valid percent-encoding in a path is still decoded, and every other request keeps working as before: files, folders (served as `index.html`),
   `/health`, `/hang`, `/console-error`, 404 for a missing file, and 403 for a path that leaves the served folder.

On `main` since [PR #156](https://github.com/BeerCanLabs/bcl-fleet/pull/156), merged on December 21, 2026 at 6:58 AM MST (reviewed head `0f97afd`, merge commit `62194f7`). On the #156 branch, run on December 21, 2026 at about 6:31 AM MST in the same way, with the preview server started as
`node qa/src/preview.ts fixtures/preview 4173`: `GET /%ZZ`, `GET /%`, `GET /%E0%A4%A`, `GET /index%ZZ.html` and `GET /a/b/%` each answered 404
`not found`, and the next `GET /` answered 200, where `main` at `fccf6cb` reset the connection and the preview server process stopped with exit
code 1. Valid percent-encoding is still decoded: `GET /index%2Ehtml` answered 200. `GET /`, `GET /index.html` and `GET /register.html` answered 200,
`GET /health` answered 200, `GET /nope.html` answered 404 `not found`, and `GET /..%2f..%2fetc/passwd` answered 403 `forbidden`, as on `main`.
The QA tests add 4 cases; 3 of them fail on `main` at `fccf6cb`.

## Grooming records and recorded approvals survive a portal restart

GA gap 14 says a product registered through the Product Portal stays registered when the portal restarts, so its kept
drafts, maps, Archie sessions and approvals can still be opened and the GA acceptance test can continue
([ga.md](ga.md), "Remaining GA gaps"). Registered products, drafts, Archie sessions, map revisions, map locks and
comments are kept in the portal data folder ([../portal/README.md](../portal/README.md), "Registered products survive a
restart"). A product's grooming records and the approvals recorded on its grooming items are not.

Checked on December 21, 2026 at about 7:02 AM MST on `main` at `62194f7`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder:

- Pantry List was registered, its PRD was submitted to Archie (a local stand-in), and the draft was kept.
- `POST /api/products/pantry-list/grooming/propose` with the PRD answered 201, and `GET /api/products/pantry-list/grooming`
  answered 200 with the proposal.
- `POST /api/products/pantry-list/items` with `epic-1` answered 201, and the product owner's approval recorded with
  `POST /api/products/pantry-list/items/epic-1/approvals` answered 201 and counted. `GET /api/products/pantry-list/items/epic-1/approvals`
  answered 200 and listed it.
- The portal process was stopped and started again on the same data folder, and the person signed in again. The product
  and its draft still opened (HTTP 200). `GET /api/products/pantry-list/grooming` answered 404 `grooming_not_found`, and
  `GET /api/products/pantry-list/items/epic-1` and `GET /api/products/pantry-list/items/epic-1/approvals` answered
  404 `item_not_found`.

The running portal builds its `GroomingWorkspace` without a data folder and keeps items and approvals in an
`InMemoryApprovalStore` (`portal/src/server.ts`). `GroomingWorkspace` can already keep each product's grooming record and
its approvals in `grooming/<product>.json` under a data folder; the grooming command-line tool uses that with `--data`.

The intended behavior:

1. On the running portal, a product's grooming record (the proposal, epic approvals and breakdowns) is kept in the portal
   data folder (`PORTAL_DATA_DIR`, default `.portal-data`), in `grooming/<product>.json`, and is still there after a
   restart.
2. A product's grooming items and the approvals recorded on them through `POST /api/products/:id/items`,
   `PUT /api/products/:id/items/:itemId` and `POST /api/products/:id/items/:itemId/approvals` are kept in the portal data
   folder too, and are still there after a restart, with the same versions and the same recorded approvals.
3. After a restart, the same access checks apply as before it: only a signed-in member of the product's team sees its
   grooming, and another product's team does not.
4. A change counts only when it is written to the data folder. If the write fails, the change is undone and the request
   fails, so what the portal shows and what the files hold stay the same.
5. A portal started without a data folder, as the tests do, keeps grooming and approvals in memory as before. The
   grooming command-line tool keeps working with its `--data` folder as before.
6. Sign-ins survive a restart too since fleet 0.48.3 ([portal-sign-in.md](portal-sign-in.md), "After a restart or an update").

On this branch, run on December 21, 2026 at about 7:05 AM MST in the same way, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder: after the restart, `GET /api/products/pantry-list/grooming`
answered 200 with the same proposal, `GET /api/products/pantry-list/items/epic-1` answered 200 with the same version, and
`GET /api/products/pantry-list/items/epic-1/approvals` answered 200 with the same recorded approval, still counted, where
`main` at `62194f7` answered 404 `grooming_not_found` and 404 `item_not_found`. An epic approved in grooming,
and its breakdown, were also still there after the restart, and the breakdown still ran. The product's grooming record is kept in
`grooming/pantry-list.json`, and its items and recorded approvals in `approvals.json`, both in the data folder. After the
restart, a person not on the team still got 404 `grooming_not_found`, and a request with no sign-in still got 401. When the data
folder could not be written, adding an item or proposing grooming failed and nothing changed in memory. An `approvals.json` that
cannot be read stops the portal at start with a message naming the file, and the file is left unchanged, the same way a
`products.json` that cannot be read does. The grooming command-line tool with `--data` still keeps and reads a product's
grooming as before. Deploy freezes, small-work requests and review rounds are still kept in memory only.
The portal tests add 6 cases; the 2 restart cases fail on `main` at `62194f7`.

Review of this branch (December 21, 2026, about 7:20 AM MST), with the portal started as it runs, found two defects in the
change above, both against intended behavior 4:

- When only the grooming record could not be written (the `grooming` folder not writable, while `approvals.json` could be),
  `POST /api/products/pantry-list/grooming/epics/1/approve` answered 500, but the epic approval it had recorded stayed, in
  memory and in `approvals.json`, and was still there after a restart. A propose whose grooming record could not be written
  likewise left its new epic and map items in `approvals.json`. A breakdown whose grooming record could not be written
  answered 500 but stayed in memory, so `GET /api/products/pantry-list/grooming` showed it until the restart.
- An `approvals.json` that could not be read stopped the portal with exit code 1, but printed the error with its stack
  trace, not a plain message like a `products.json` that cannot be read.

The fix: when a grooming propose, epic approval, item approval or item version change fails after it changed the product's
items or approvals, those items and approvals are put back as they were, in memory and in `approvals.json`, and the failure
is still answered. A breakdown is added to the kept grooming record only after the record is written. An `approvals.json`
that cannot be read stops the portal with exit code 1 and one plain message naming the file, and the file is left unchanged.

## Deploy freezes, small-work requests and review rounds survive a portal restart

GA gap 14 says a product registered through the Product Portal stays registered when the portal restarts, so its kept
drafts, maps, Archie sessions and approvals can still be opened and the GA acceptance test can continue
([ga.md](ga.md), "Remaining GA gaps"). Registered products, drafts, maps, grooming records and recorded approvals are
kept in the portal data folder ([../portal/README.md](../portal/README.md), "Registered products survive a restart").
A product's deploy freeze, its small-work requests and its review rounds are not.

Checked on December 21, 2026 at about 7:37 AM MST on `main` at `10f0172`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder:

- Pantry List was registered. `POST /api/small-work` with "Fix the checkout button" and with "Fix a typo" answered 201
  for two requests of `pantry-list`. `POST /api/small-work/<id>/size-check` on the first answered 200, status `sized`.
- `PUT /api/start-state/pantry-list` with `{"deployFreeze":true}` answered 200 `{"productId":"pantry-list","deployFreeze":true}`.
  `POST /api/small-work/<id>/start` on the first request answered 200 with status `waiting`, because of the freeze.
- `POST /api/products/pantry-list/review-rounds` twice answered 201, rounds 1 and 2.
- After the portal process was stopped and started again on the same data folder, and the person signed in again, the
  product still opened (HTTP 200), but `GET /api/start-state/pantry-list` answered 200
  `{"productId":"pantry-list","deployFreeze":false}`, `GET /api/small-work` answered 200 `[]`,
  `GET /api/small-work/<id>` for each request answered 404 `request_not_found`, and
  `GET /api/products/pantry-list/review-rounds` answered 200 `[]`. A new review round then started again at round 1.
- The same loss happened on a portal pointed at a local factory fake, with factory sign-in.

The running portal keeps deploy freezes in an `InMemoryProductStartState`, small-work requests in an
`InMemorySmallWorkStore`, and review rounds in a `Map` in `portal/src/server.ts`. A lost deploy freeze matters most: after
a restart, small work that the freeze was holding can start.

The intended behavior:

1. On the running portal, a product's deploy freeze, set or cleared with `PUT /api/start-state/:productId`, is kept in
   the portal data folder (`PORTAL_DATA_DIR`, default `.portal-data`) and is still set after a restart, so Flo's start
   check still makes small work for that product wait.
2. Small-work requests submitted with `POST /api/small-work`, with their size checks, start checks, status and backlog
   flag, are kept in the portal data folder and are still there after a restart, with the same ids, so they can still be
   read, size-checked and started.
3. A product's review rounds, started with `POST /api/products/:id/review-rounds`, are kept in the portal data folder and
   are still listed in the same order after a restart, and the next round continues the count.
4. A change counts only when it is written to the data folder. If the write fails, the change is undone and the request
   fails, so what the portal shows and what the files hold stay the same.
5. A kept file that cannot be read stops the portal at start with one plain message naming the file, and the file is left
   unchanged, the same way a `products.json` or `approvals.json` that cannot be read does.
6. A portal started without a data folder, as the tests do, keeps deploy freezes, small-work requests and review rounds in
   memory as before.
7. Who may read or change them does not change.
8. Sign-ins survive a restart too since fleet 0.48.3 ([portal-sign-in.md](portal-sign-in.md), "After a restart or an update").

On this branch, run on December 21, 2026 at about 7:40 AM MST in the same way, after the restart
`GET /api/start-state/pantry-list` answered 200 `{"productId":"pantry-list","deployFreeze":true}`, `GET /api/small-work`
answered 200 with both requests, with the same ids, statuses and size check, `GET /api/small-work/<id>` answered 200 for
each, and `GET /api/products/pantry-list/review-rounds` answered 200 with rounds 1 and 2; the next review round was
round 3. Where `main` at `10f0172` answered `{"deployFreeze":false}`, `[]`, 404 `request_not_found` and `[]`, and started
again at round 1. After the restart, the second request, size-checked and then started, answered 200 with status
`waiting` and the reason "product is in deploy freeze; small work waits"; after the freeze was cleared, it started.
The same held on a portal pointed at a local factory fake, with factory sign-in. The deploy freezes are kept in
`deploy-freezes.json`, the small-work requests in `small-work/<id>.json` (since December 28, 2026; `small-work.json` holds the ones from before) and the review rounds in `review-rounds.json`, all in
the data folder. When the data folder could not be written, setting a freeze, submitting a small-work request or starting
a review round answered 500 and nothing changed in memory. A kept file that cannot be read stops the portal at start
with exit code 1 and one plain message naming the file, and the file is left unchanged. A portal started without a data
folder keeps them in memory as before. The portal tests add 6 cases; 5 of them fail on `main` at `10f0172`.

## Only the product team reads and changes a product's grooming items and recorded approvals

[../process/grooming.md](../process/grooming.md), "Product teams do not see each other's grooming", says a read of a
product's grooming by someone who is not on that product's team fails closed: the grooming is not found. A product's
grooming items and the approvals recorded on them ("Grooming records and recorded approvals survive a portal restart"
above) are part of that grooming, but the item routes check only that someone is signed in.

Checked on December 21, 2026 at about 7:57 AM MST on `main` at `7c1de31`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder. Pantry List was registered with `pat.po` as its
only team member (product owner). `pat.po` added item `epic-1` with `POST /api/products/pantry-list/items` (201) and
recorded the product owner's approval with `POST /api/products/pantry-list/items/epic-1/approvals` (201, counted).
Signed in as `other.po`, who is not on the team:

- `GET /portal-api/products/pantry-list` answered 404 `product_not_found`, and `GET /api/products/pantry-list/grooming`
  answered 404 `grooming_not_found`.
- `GET /api/products/pantry-list/items/epic-1` answered 200 with the item, and
  `GET /api/products/pantry-list/items/epic-1/approvals` answered 200 and listed the recorded approval.
- `POST /api/products/pantry-list/items` with `epic-2` answered 201 and added the item.
- `PUT /api/products/pantry-list/items/epic-1` with version 5 answered 200 and changed the item to version 5. After that,
  `GET /api/products/pantry-list/items/epic-1/approvals` as `pat.po` listed the product owner's approval as `stale`, so it
  no longer counted.
- `POST /api/products/pantry-list/items/epic-2/approvals` answered 201 and recorded an approval marked `ignored`.

The same happened on a portal pointed at a local factory fake with factory sign-in, with `user:pat-po` on the team and
`user:other-po` not on it. A request with no sign-in to `GET /api/products/pantry-list/items/epic-1` answered 401.

The intended behavior:

1. Only a signed-in member of the product's team may read or change that product's grooming items and the approvals
   recorded on them: `POST /api/products/:id/items`, `GET` and `PUT /api/products/:id/items/:itemId`, and `GET` and
   `POST /api/products/:id/items/:itemId/approvals`. A team member is someone listed on the product's team, the same
   people who may see the product's grooming.
2. A signed-in person who is not on the product's team gets HTTP 404 `product_not_found` on these routes, the same
   answer as `GET /portal-api/products/:id` for a product they are not on, and nothing is added, changed or recorded.
   They do not learn whether the item exists.
3. A request with no sign-in still gets HTTP 401 `unauthorized` ("sign in required").
4. For team members nothing changes: any team member may add an item, change its version, read the item and its
   approvals, and record an approval, and which approvals count is decided as before
   ([../process/approval.md](../process/approval.md), "When an approval counts"). An unknown item still answers
   404 `item_not_found`, and an unknown product still answers 404 `product_not_found`.
5. This holds the same way on a portal with no factory configured and on a portal pointed at a factory.

On this branch, run on December 21, 2026 at about 7:59 AM MST in the same way, signed in as `other.po`, all five item
requests (`GET .../items/epic-1`, `GET .../items/epic-1/approvals`, `POST .../items` with `epic-2`,
`PUT .../items/epic-1` with version 5, and `POST .../items/epic-2/approvals`) answered 404 `product_not_found`, where
`main` at `7c1de31` answered 200 or 201. Afterwards `pat.po` still read `epic-1` at version 1, and the product owner's
approval still counted. The same held on a portal pointed at a local factory fake with factory sign-in. `pat.po` and
the other team members still add items, change versions, read items and approvals and record approvals as before, a
request with no sign-in still gets 401, and an unknown item still answers 404 `item_not_found` to a team member. A
recorded owner who is not on the product's team is refused like anyone else not on the team. The portal tests add 2
cases; the case for a person not on the team fails on `main` at `7c1de31`.

Still open: the grooming write routes (`POST /api/products/:id/grooming/propose`, `POST .../grooming/epics/:n/approve`
and `POST .../grooming/epics/:n/breakdown`) still take requests from a signed-in person who is not on the product's team,
although that person cannot read the grooming (404 `grooming_not_found`). An approval recorded that way is marked
`ignored` and does not count.

## Only the product team proposes, approves and breaks down a product's grooming

"Only the product team reads and changes a product's grooming items and recorded approvals" above limits a product's
grooming items and recorded approvals to the product's team, and [../process/grooming.md](../process/grooming.md),
"Product teams do not see each other's grooming", says a read of a product's grooming by someone who is not on that
product's team fails closed. The grooming write routes check only that someone is signed in.

Checked on December 21, 2026 at about 8:16 AM MST on `main` at `6f721a3`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder. Pantry List was registered with `pat.po` as its
only team member (product owner). `pat.po` proposed grooming from the PRD with `POST /api/products/pantry-list/grooming/propose`
(201), approved epic 1 (201, counted) and broke it down (200). Signed in as `other.po`, who is not on the team:

- `GET /api/products/pantry-list/grooming` answered 404 `grooming_not_found`.
- `POST /api/products/pantry-list/grooming/propose` with the same PRD answered 201 and wrote a new proposal.
- `POST /api/products/pantry-list/grooming/epics/1/approve` with role `product_owner` answered 201 and recorded an
  approval marked `ignored`, which `pat.po` then saw listed on `epic-1`.
- `POST /api/products/pantry-list/grooming/propose` with `start_number` 50 answered 201, replaced the product's proposal
  (the grooming then listed epic #50 instead of #1 and no longer listed the breakdown of epic 1), and changed the
  grooming file and `approvals.json`.
- After `pat.po` approved epic 50, `POST /api/products/pantry-list/grooming/epics/50/breakdown` as `other.po` answered
  200 with the breakdown and its stories.

The same happened on a portal pointed at a local factory fake with factory sign-in, with `user:pat-po` on the team and
`user:other-po` not on it. A request with no sign-in to any of the three write routes answered 401.

The intended behavior:

1. Only a signed-in member of the product's team may propose, approve an epic or break down an epic for that product:
   `POST /api/products/:id/grooming/propose`, `POST /api/products/:id/grooming/epics/:n/approve` and
   `POST /api/products/:id/grooming/epics/:n/breakdown`. A team member is someone listed on the product's team, the same
   people who may read and change the product's grooming items.
2. A signed-in person who is not on the product's team, including a fleet admin who is not on it and a recorded owner who
   is not on it, gets HTTP 404 `product_not_found` on these routes, the same answer as on the item routes, and nothing is
   proposed, approved, recorded or broken down.
3. A request with no sign-in still gets HTTP 401 `unauthorized` ("sign in required").
4. For team members nothing changes: any team member may propose, approve an epic and break down an approved epic, and
   which approvals count is decided as before ([../process/approval.md](../process/approval.md), "When an approval counts").
   An epic that is not approved still answers 409 `epic_unapproved` to a team member's breakdown, and an unknown product
   still answers 404 `product_not_found`.
5. This holds the same way on a portal with no factory configured and on a portal pointed at a factory.

On this branch, run on December 21, 2026 at about 8:18 AM MST in the same way, signed in as `other.po` or as `admin.ann`,
`POST .../grooming/propose` with `start_number` 50, `POST .../grooming/epics/1/approve` and
`POST .../grooming/epics/1/breakdown` answered 404 `product_not_found`, where `main` at `6f721a3` answered 201, 201 and
409 `epic_unapproved`; a propose with a body that is not JSON answered 404 `product_not_found` to them, where `main`
answered 400 `invalid_json`. The grooming file and `approvals.json` were unchanged after those requests. Team members
in every role (product owner, tech lead, designer, developer) still propose, approve and break down as before, a
request with no sign-in still gets 401, and an unknown product still answers 404 `product_not_found`. The same held
on a portal pointed at a local factory fake with factory sign-in. The recorded owner `olive.owner` registered Shelf
Notes, proposed its grooming, and then changed the team to `pat.po` only; afterwards `olive.owner` got 404
`product_not_found` on the three write routes, where `main` answered 201, 201 and 409, but `GET .../grooming` still
answered 200 to `olive.owner`, because the grooming read checks the team kept in the grooming record when it was
proposed, not the product's current team. The portal tests add 2 cases; the case for a person not on the team fails on
`main` at `6f721a3`.

Still open: `GET /api/products/:id/grooming` checks the team kept in the grooming record, so someone removed from the
product's team after the proposal can still read the grooming. The small-work, deploy-freeze and review-round routes
still work with no sign-in.

## Only the product's current team reads a product's grooming

"Only the product team proposes, approves and breaks down a product's grooming" above limits the grooming write
routes to the product's current team, and [../process/grooming.md](../process/grooming.md), "Product teams do not see
each other's grooming", says a read by someone who is not on that product's team fails closed: the grooming is not
found. `GET /api/products/:id/grooming` checks the team kept in the product's grooming record when it was proposed, not
the product's current team.

Checked on December 21, 2026 at about 8:57 AM MST on `main` at `3d5714a`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder. Pantry List was registered with the team
`pat.po` (product owner), `tl.lee` (tech lead), `dee.sign` (designer), `dev.dan` (developer) and `quinn.qa` (QA).
`pat.po` proposed grooming from the PRD (201), approved epic 1 (201, counted) and broke it down (200). Every team member
read the grooming with `GET /api/products/pantry-list/grooming` (200); `other.po`, `admin.ann` and `new.ned`, not on the
team, got 404 `grooming_not_found`, and a request with no sign-in got 401. `pat.po` then changed the team to `pat.po`,
`dee.sign`, `dev.dan` and `new.ned` (tech lead), removing `tl.lee` and `quinn.qa`. Afterwards:

- `GET /api/products/pantry-list/grooming` as `tl.lee` or `quinn.qa`, removed from the team, still answered 200 with the
  proposal, its epics and the breakdown of epic 1, although `GET /api/products/pantry-list/items/epic-1` answered 404
  `product_not_found` to them and their propose and epic approve requests answered 404 `product_not_found`.
- `GET /api/products/pantry-list/grooming` as `new.ned`, added to the team, answered 404 `grooming_not_found`, although
  `GET /api/products/pantry-list/items/epic-1` answered 200 to `new.ned`.
- After a portal restart on the same data folder, the same held.

The same happened on a portal pointed at a local factory fake with factory sign-in, with `user:tl-lee` and
`user:quinn-qa` removed and `user:new-ned` added.

The intended behavior:

1. `GET /api/products/:id/grooming` is answered for a signed-in member of the product's current team, the team the
   product has now, the same people who may read and change its grooming items and propose, approve an epic or break
   down an epic for it.
2. A signed-in person who is not on the product's current team, including someone removed from the team after the
   grooming was proposed, a fleet admin who is not on it and a recorded owner who is not on it, gets HTTP 404
   `grooming_not_found`, the same answer as someone who was never on the team.
3. A signed-in person added to the team after the grooming was proposed reads it (HTTP 200), like the other current
   team members.
4. A request with no sign-in still gets HTTP 401 `unauthorized` ("sign in required"). A product with no grooming still
   answers 404 `grooming_not_found` to a team member, and an unknown product still answers 404 `product_not_found`.
   (Since December 27, 2026 an unknown product answers `grooming_not_found` too, so the answer does not tell someone
   outside the team whether a product exists.)
5. Reading does not change the grooming record or the saved approvals.
6. This holds the same way on a portal with no factory configured and on a portal pointed at a factory, and after a
   portal restart.

On this branch, run on December 21, 2026 at about 9:00 AM MST in the same way, after the team change
`GET /api/products/pantry-list/grooming` answered 404 `grooming_not_found` to `tl.lee` and `quinn.qa`, removed from the
team, and 200 with the proposal, its epics and the breakdown of epic 1 to `new.ned`, added to the team, where `main` at
`3d5714a` answered 200 to `tl.lee` and `quinn.qa` and 404 `grooming_not_found` to `new.ned`. `pat.po`, `dee.sign` and
`dev.dan`, still on the team, still read it (200); `other.po` and the fleet admin `admin.ann`, not on the team, still got
404 `grooming_not_found`; a request with no sign-in still got 401; an unknown product still answered 404
`product_not_found`; and the grooming file and `approvals.json` were unchanged by the reads. The recorded owner
`olive.owner` registered Shelf Notes with `olive.owner` and `pat.po` on the team, proposed its grooming, and then
changed the team to `pat.po` only; afterwards `GET /api/products/shelf-notes/grooming` answered 404
`grooming_not_found` to `olive.owner`, where `main` answered 200. The same held after a portal restart and on a portal
pointed at a local factory fake with factory sign-in. The portal tests add 2 cases; the case for a team change fails on
`main` at `3d5714a`.

Still open: after a team change, grooming epic approvals and breakdown still decide which approvals count from the team
kept in the grooming record when it was proposed, not the product's current team. Checked on `main` at `3d5714a`:
Shelf Notes was proposed with `olive.owner` as product owner and `pat.po` as tech lead, then the team was changed to
`pat.po` as product owner only; `POST /api/products/shelf-notes/grooming/epics/1/approve` with role `product_owner` as
`pat.po` answered 201 with the approval marked `ignored` ("member pat.po holds tech_lead, not product_owner"), and the
breakdown answered 409 `epic_unapproved`, although `GET /api/products/shelf-notes/items/epic-1/approvals` listed the
same approval as counting. The small-work, deploy-freeze and review-round routes still work with no sign-in. A grooming
file that is not valid JSON answers HTTP 500 `error` with the JSON parser's message on `GET /api/products/:id/grooming`
(checked on `main` at `3d5714a`). A write that fails, such as a data folder that cannot be written, answers HTTP 500
whose message includes the file path on disk.

## Grooming epic approvals and breakdowns use the product's current team and approval rule

"Only the product's current team reads a product's grooming" above makes reading a product's grooming follow
the product's current team. [../process/approval.md](../process/approval.md) says whether an approval of a grooming
item counts is decided from the product's team and its approval rule. The grooming item routes
(`POST` and `GET /api/products/:id/items/:item/approvals`) use the product's current team and its current approval
rule. `POST /api/products/:id/grooming/epics/:n/approve` and `POST /api/products/:id/grooming/epics/:n/breakdown`
decide which approvals count from the team and the approval rule kept in the product's grooming record when it was
proposed, not the product's current team and current approval rule.

Checked on December 21, 2026 at about 9:17 AM MST on `main` at `d3d3912`, with the portal started as it runs, with no
factory configured and the development sign-in on, on a new data folder:

- Shelf Notes was registered with `olive.owner` (product owner) and `pat.po` (tech lead), and `olive.owner` proposed
  its grooming (201). `olive.owner` then changed the team to `pat.po` as product owner only (200).
  `POST /api/products/shelf-notes/grooming/epics/1/approve` with role `product_owner` as `pat.po` answered 201 with
  the epic and map approvals marked `ignored` ("member pat.po holds tech_lead, not product_owner") and
  `move_on.approved` false. `POST /api/products/shelf-notes/grooming/epics/1/breakdown` as `pat.po` answered 409
  `epic_unapproved`, although `GET /api/products/shelf-notes/items/epic-1/approvals` listed the same approval as
  counting. The same held after a portal restart on the same data folder.
- Pantry List was registered with `pat.po` (product owner) and `tl.lee` (tech lead). `pat.po` proposed its grooming
  (201) and approved epic 1 (201, counted). `pat.po` then changed the team to `tl.lee` as product owner only (200),
  removing `pat.po`. `GET /api/products/pantry-list/items/epic-1/approvals` listed `pat.po`'s approval as `ignored`
  ("member pat.po is not on the product team"), but `POST /api/products/pantry-list/grooming/epics/1/breakdown` as
  `tl.lee` answered 200 and broke the epic down.
- Shelf Notes was registered with `olive.owner` (product owner) and `pat.po` (tech lead), and its grooming was
  proposed (201). `olive.owner` then changed the approval rule with `PUT /api/products/shelf-notes/config`
  `{"approval_rule":{"roles":["tech_lead"]}}` (200). `POST /api/products/shelf-notes/grooming/epics/1/approve`
  with role `tech_lead` as `pat.po` answered 201 with the approvals marked `ignored` ("role tech_lead is not
  required by the product approval rule"), and the breakdown answered 409 `epic_unapproved`, although
  `GET /api/products/shelf-notes/items/epic-1/approvals` listed the same approval as counting under the rule
  `tech_lead`.

The same happened on a portal pointed at a local factory fake with factory sign-in.

The intended behavior:

1. `POST /api/products/:id/grooming/epics/:n/approve` decides whether the epic and epic map approvals count, and
   whether the epic may move on, from the product's current team and its current approval rule, the same team and
   rule `GET /api/products/:id/items/:item/approvals` uses.
2. `POST /api/products/:id/grooming/epics/:n/breakdown` decides whether the epic and its epic map are approved from
   the product's current team and its current approval rule, the same way.
3. After a team change, an approval by a person who holds a required role on the current team counts, even if that
   person held another role, or was not on the team, when the grooming was proposed. An approval by a person who is
   not on the current team, or who no longer holds the role they approved for, no longer counts, so a breakdown that
   depends only on that approval is refused with HTTP 409 `epic_unapproved`.
4. After the approval rule changes, an approval for a role the current rule requires counts, and an approval for a
   role it no longer requires does not.
5. For any epic, the grooming approve and breakdown answers agree with what
   `GET /api/products/:id/items/:item/approvals` lists as counting for that epic and its epic map.
6. Who may call these routes does not change: only a signed-in member of the product's current team; anyone else
   signed in gets HTTP 404 `product_not_found`, and a request with no sign-in gets HTTP 401 `unauthorized`. A product
   whose team and approval rule have not changed since the proposal answers as before. An epic already broken down
   stays broken down.
7. This holds the same way on a portal with no factory configured and on a portal pointed at a factory, and after a
   portal restart.
8. The grooming command-line tool has no product registry, so it keeps using the team and approval rule kept in the
   grooming record.

On this branch, run on December 21, 2026 at about 9:19 AM MST in the same way, on Shelf Notes after the team change to
`pat.po` as product owner only, `POST /api/products/shelf-notes/grooming/epics/1/approve` with role `product_owner`
as `pat.po` answered 201 with the epic and map approvals marked `counts` and `move_on.approved` true, and the
breakdown as `pat.po` answered 200 `broken_down`, where `main` at `d3d3912` marked the approvals `ignored` and
answered 409 `epic_unapproved`. On Pantry List, after `pat.po` approved epic 1 and was then removed from the team,
`POST /api/products/pantry-list/grooming/epics/1/breakdown` as `tl.lee` answered 409 `epic_unapproved`, where `main`
answered 200 and broke the epic down. On Shelf Notes after the approval rule was changed to `tech_lead`,
`pat.po`'s `tech_lead` approval answered 201 marked `counts`, and the breakdown answered 200, where `main` marked it
`ignored` and answered 409. With no team or rule change, the product owner's approval still counted, a tech lead
approving as `product_owner` was still `ignored`, and the breakdown still needed the product owner's approval. A
signed-in person not on the current team still got 404 `product_not_found` on these routes, and a request with no
sign-in still got 401. The same held after a portal restart and on a portal pointed at a local factory fake with
factory sign-in. The portal tests add 4 cases; the 3 cases for a team or approval rule change fail on `main` at
`d3d3912`.

Still open: the grooming command-line tool's `list` still uses the team kept in the grooming record. The small-work,
deploy-freeze and review-round routes still work with no sign-in. A grooming file that is not valid JSON answers
HTTP 500 `error` with the JSON parser's message. A write that fails, such as a data folder that cannot be written,
answers HTTP 500 whose message includes the file path on disk.

## The grooming command-line tool's list uses the product's current team

"Only the product's current team reads a product's grooming" above makes `GET /api/products/:id/grooming` follow
the product's current team in the product registry (`products.json` in the portal data folder). The grooming
command-line tool's `list --product <id> --actor <handle> --data <dir>` reads the same data folder (`--data`, or
`PORTAL_DATA_DIR`, default `.portal-data`), but it shows the grooming to a member of the team kept in the
product's grooming record when it was proposed.

Checked on December 21, 2026 at about 9:37 AM MST on `main` at `f65833d`: Pantry List was registered through the
portal, started as it runs, with no factory configured and the development sign-in on, with `pat.po` (product
owner), `tl.lee` (tech lead), `dee.sign` (designer), `dev.dan` (developer) and `quinn.qa` (QA), and `pat.po`
proposed its grooming (201). `pat.po` then changed the team to `pat.po`, `dee.sign`, `dev.dan` and `new.ned`
(tech lead) (200), removing `tl.lee` and `quinn.qa` and adding `new.ned`. The portal was then stopped.
`GET /api/products/pantry-list/grooming` before the stop answered 404 `grooming_not_found` for `tl.lee` and
`quinn.qa`, 200 for `new.ned`, 200 for `pat.po` and `dee.sign`, and 404 for `other.po`, who was never on the
team. `node portal/src/grooming/cli.ts list --product pantry-list --actor <handle> --data <dir>` on that data
folder answered:

- `tl.lee` and `quinn.qa` (removed): exit 0, with the product, status, epics and breakdowns. The same for
  `tl.lee` with `PORTAL_DATA_DIR` instead of `--data`.
- `new.ned` (added): exit 1 `grooming_forbidden: this product team's grooming is not visible to that actor`.
- `pat.po` and `dee.sign` (current team): exit 0, with the grooming.
- `other.po` (never on the team): exit 1 `grooming_forbidden`.

In a data folder made only by the command-line tool (`propose --product pantry-list --team <team.yaml> --data
<dir>`), which has no `products.json`, and in copies of the portal data folder with `products.json` removed or
with Pantry List taken out of `products.json`, `list` answered the same way. `view <item> --role <role>` reads a
grooming item file and prints that role's view; it reads no grooming record and no team.

The intended behavior:

1. When the data folder's `products.json` lists the product, `list` shows the product's grooming only to a member
   of the product's current team in `products.json`, the same team `GET /api/products/:id/grooming` uses. Someone
   removed from the team after the proposal is refused with exit 1 `grooming_forbidden`, and someone added to the
   team sees the grooming (exit 0). A current member still sees it, and someone never on the team is still
   refused.
2. When the data folder has no `products.json`, or `products.json` does not list the product, there is no current
   team to read, so `list` keeps using the team kept in the grooming record, as before. This covers a data folder
   made only by the command-line tool.
3. When `products.json` is there but cannot be read, is not valid JSON, or does not hold a list of products, the
   current team is unknown, so `list` fails closed: it exits 1 without showing the grooming and prints one plain
   message that names `products.json`, not the file path, and does not fall back to the team kept in the grooming
   record.
4. A product with no grooming still answers exit 1 `grooming_not_found`, as before. `list` changes nothing in the
   data folder. The other command-line actions are not changed by this.

On this branch, run on December 21, 2026 at about 9:42 AM MST in the same way, on the same portal data folder after the
team change, `node portal/src/grooming/cli.ts list --product pantry-list --actor <handle> --data <dir>` answered:

- `tl.lee` and `quinn.qa` (removed): exit 1 `grooming_forbidden: this product team's grooming is not visible to that
  actor`, where `main` at `f65833d` answered exit 0 with the grooming. The same for `tl.lee` with `PORTAL_DATA_DIR`
  instead of `--data`.
- `new.ned` (added): exit 0, with the product, status, epics and breakdowns, where `main` answered exit 1
  `grooming_forbidden`.
- `pat.po` and `dee.sign` (current team): exit 0, with the grooming, as on `main`.
- `other.po` (never on the team): exit 1 `grooming_forbidden`, as on `main`.

In a data folder made only by the command-line tool, with no `products.json`, and in copies of the portal data folder
with `products.json` removed or with Pantry List taken out of `products.json`, `list` answered as on `main`: exit 0 for
members of the team kept in the grooming record, and exit 1 `grooming_forbidden` for `new.ned` and `other.po`. When
`products.json` was not valid JSON, did not hold a list of products, or held a product record that is not valid, `list`
answered exit 1 `registry_file_unreadable: products.json in the data folder cannot be used, so the current team is
unknown. Nothing was listed.`, for every actor and without the file path, where `main` used the team kept in the
grooming record. A product with no grooming still answered exit 1 `grooming_not_found`. With no team change, every
member of the team still got exit 0 and others exit 1. The command-line `approve` and `breakdown` answered the same on
this branch and on `main`. `list` did not change `products.json`. The portal tests add 4 cases; the case for a team
change and the case for a `products.json` that cannot be used fail on `main` at `f65833d`.

Still open: the grooming command-line tool's `approve` and `breakdown` still decide which approvals count from the team
and approval rule kept in the grooming record, not the product's current team and current approval rule. After a team
change on a portal data folder, where `POST /api/products/:id/grooming/epics/:n/approve` now counts the new product
owner's approval, the command-line `approve --product pantry-list --epic 1 --actor pat.po --role product_owner` for
`pat.po`, made product owner by the team change, answered exit 1 with the approvals not counted ("member pat.po holds
tech_lead, not product_owner"), and the command-line `breakdown` answered exit 1 `epic_unapproved`. The small-work,
deploy-freeze and review-round routes still work with no sign-in. A grooming file that is not valid JSON answers
HTTP 500 `error` with the JSON parser's message. A write that fails, such as a data folder that cannot be written,
answers HTTP 500 whose message includes the file path on disk.

## The grooming command-line tool's approve and breakdown use the product's current team and approval rule

"Grooming epic approvals and breakdowns use the product's current team and approval rule" above makes the portal's
`POST /api/products/:id/grooming/epics/:n/approve` and `POST /api/products/:id/grooming/epics/:n/breakdown` decide
which approvals count from the product's current team in the product registry (`products.json` in the portal data
folder) and its current approval rule (the product's config in the data folder, or the default rule `product_owner`
when the product has no config). "The grooming command-line tool's list uses the product's current team" above makes
the command-line `list` use the current team from `products.json` when it lists the product. The grooming
command-line tool's `approve --product <id> --epic <n> --actor <handle> --role <role> --instruction <text> --data
<dir>` and `breakdown --product <id> --epic <n> --data <dir>` read the same data folder, but they still decide which
approvals count from the team and approval rule kept in the product's grooming record when it was proposed.

Checked on December 21, 2026 at about 10:03 AM MST on `main` at `d32e637`, on products registered through the portal,
started as it runs, with no factory configured and the development sign-in on. Each case was set up through the
portal, the portal was stopped, and the data folder was copied twice: the portal was started again on one copy to
get the portal routes' answers, and the command-line tool was run on the other.

- New product owner after a team change. Shelf Notes was registered with `olive.owner` (product owner) and `pat.po`
  (tech lead), and `olive.owner` proposed its grooming (201). `olive.owner` then changed the team to `pat.po` as
  product owner only (200). The portal's `POST /api/products/shelf-notes/grooming/epics/1/approve` with role
  `product_owner` as `pat.po` answered 201 with the epic and map approvals counted and `move_on.approved` true, and
  the portal's breakdown as `pat.po` answered 200 `broken_down`. `node portal/src/grooming/cli.ts approve --product
  shelf-notes --epic 1 --actor pat.po --role product_owner --instruction "I approve this epic and its map" --data
  <dir>` answered exit 1 with the epic and map approvals not counted ("member pat.po holds tech_lead, not
  product_owner") and `approved` false, and the command-line `breakdown --product shelf-notes --epic 1 --data <dir>`
  answered exit 1 `epic_unapproved`.
- Approver removed after approving. Pantry List was registered with `pat.po` (product owner) and `tl.lee` (tech
  lead). `pat.po` proposed its grooming (201) and approved epic 1 through the portal (201, counted). `pat.po` then
  changed the team to `tl.lee` as product owner only (200), removing `pat.po`.
  `GET /api/products/pantry-list/items/epic-1/approvals` listed `pat.po`'s approval as not counting ("member pat.po
  is not on the product team"), and the portal's breakdown as `tl.lee` answered 409 `epic_unapproved`. The
  command-line `breakdown --product pantry-list --epic 1 --data <dir>` answered exit 0 and broke the epic down.
- Role change. Role Swap was registered with `pat.po` (product owner) and `tl.lee` (tech lead), and its grooming was
  proposed (201). `pat.po` then changed the team to `pat.po` as tech lead and `tl.lee` as product owner (200). The
  portal's approve with role `product_owner` as `tl.lee` answered 201 with the approvals counted, and the portal's
  breakdown answered 200. The command-line `approve` as `tl.lee` with role `product_owner` answered exit 1 with the
  approvals not counted ("member tl.lee holds tech_lead, not product_owner"), and the command-line `breakdown`
  answered exit 1 `epic_unapproved`.
- Approval rule change. Rule Notes was registered with `olive.owner` (product owner) and `pat.po` (tech lead), and
  its grooming was proposed (201). `olive.owner` then changed the approval rule with `PUT
  /api/products/rule-notes/config` `{"approval_rule":{"roles":["tech_lead"]}}` (200). The portal's approve with role
  `tech_lead` as `pat.po` answered 201 with the approvals counted, and the portal's breakdown answered 200. The
  command-line `approve` as `pat.po` with role `tech_lead` answered exit 1 with the approvals not counted ("role
  tech_lead is not required by the product approval rule"), and the command-line `breakdown` answered exit 1
  `epic_unapproved`.
- No change. With no team or rule change, the command-line `approve` as the product owner `pat.po` with role
  `product_owner` answered exit 0 with the approvals counted, and the command-line `breakdown` answered exit 0,
  the same outcome as the portal (201 counted, breakdown 200). The command-line `approve` as the tech lead `tl.lee`
  with role `product_owner` answered exit 1 with the approvals not counted, and the breakdown exit 1
  `epic_unapproved`, the same outcome as the portal (201 not counted, breakdown 409).

In copies of the portal data folder with `products.json` removed or with the product taken out of `products.json`,
and in copies where `products.json` was not valid JSON or did not hold a list of products, the command-line
`approve` and `breakdown` answered the same as on the portal data folder, from the team and approval rule kept in
the grooming record. In a data folder made only by the command-line tool (`propose --product pantry-list --team
<team.yaml> --data <dir>`), which has no `products.json`, the product owner's `approve` answered exit 0 and the
`breakdown` exit 0.

The intended behavior:

1. When the data folder's `products.json` lists the product, the command-line `approve` decides whether the epic and
   epic map approvals count, and whether the epic may move on, from the product's current team in `products.json`
   and its current approval rule, the same team and rule the portal's `POST
   /api/products/:id/grooming/epics/:n/approve` uses. The current approval rule is the product's latest config in
   the data folder (`<product>.config.json`), or the default rule `product_owner` when the product has no config.
2. When `products.json` lists the product, the command-line `breakdown` decides whether the epic and its epic map
   are approved from the product's current team and its current approval rule, the same way as the portal's `POST
   /api/products/:id/grooming/epics/:n/breakdown`.
3. After a team change, an approval by a person who holds a required role on the current team counts, even if that
   person held another role, or was not on the team, when the grooming was proposed. An approval by a person who is
   not on the current team, or who no longer holds the role they approved for, no longer counts, so a breakdown that
   depends only on that approval is refused with exit 1 `epic_unapproved`.
4. After the approval rule changes, an approval for a role the current rule requires counts, and an approval for a
   role it no longer requires does not.
5. When the data folder has no `products.json`, or `products.json` does not list the product, there is no current
   team or current approval rule to read, so `approve` and `breakdown` keep using the team and approval rule kept in
   the grooming record, as before, the same choice `list` makes. This covers a data folder made only by the
   command-line tool.
6. When `products.json` is there but cannot be read, is not valid JSON, or does not hold a list of products, the
   current team is unknown, so `approve` and `breakdown` fail closed, as `list` does: they exit 1, record no
   approval and break down nothing, and print one plain message that names `products.json`, not the file path, and
   do not fall back to the team and approval rule kept in the grooming record. When `products.json` lists the
   product but the product's `<product>.config.json` cannot be read or is not valid JSON, the current approval rule
   is unknown, so they fail closed the same way, with one plain message that names `<product>.config.json`, not
   the file path.
7. A product with no grooming still answers exit 1 `grooming_not_found`, as before. A product whose team and
   approval rule have not changed since the proposal answers as before. `approve` and `breakdown` do not change
   `products.json` or the product's config. The other command-line actions are not changed by this.

On this branch, run on December 21, 2026 at about 10:08 AM MST in the same way, on the same cases:

- New product owner after a team change (Shelf Notes). The command-line `approve --product shelf-notes --epic 1
  --actor pat.po --role product_owner` answered exit 0 with the epic and map approvals counted and `approved` true,
  and the command-line `breakdown` answered exit 0 `broken_down`, where `main` at `d32e637` answered exit 1 with
  the approvals not counted ("member pat.po holds tech_lead, not product_owner") and exit 1 `epic_unapproved`. The
  portal routes answered 201 counted and 200, as on `main`.
- Approver removed after approving (Pantry List). The command-line `breakdown --product pantry-list --epic 1`
  answered exit 1 `epic_unapproved`, where `main` answered exit 0 and broke the epic down. The portal's breakdown
  answered 409 `epic_unapproved`, as on `main`.
- Role change (Role Swap). The command-line `approve` as `tl.lee` with role `product_owner` answered exit 0 with the
  approvals counted, and the command-line `breakdown` answered exit 0, where `main` answered exit 1 with the
  approvals not counted ("member tl.lee holds tech_lead, not product_owner") and exit 1 `epic_unapproved`. The
  command-line `approve` as `pat.po`, now tech lead, with role `product_owner` answered exit 1 with the approvals
  not counted.
- Approval rule change (Rule Notes, rule `tech_lead`). The command-line `approve` as `pat.po` with role `tech_lead`
  answered exit 0 with the approvals counted, and the command-line `breakdown` answered exit 0, where `main`
  answered exit 1 with the approvals not counted ("role tech_lead is not required by the product approval rule")
  and exit 1 `epic_unapproved`.
- No change. The command-line `approve` as the product owner answered exit 0 and the `breakdown` exit 0; the
  command-line `approve` as the tech lead with role `product_owner` answered exit 1 with the approvals not counted,
  and the `breakdown` exit 1 `epic_unapproved`, as on `main`. A product with no grooming still answered exit 1
  `grooming_not_found`.
- No `products.json`, or the product not listed in it. In copies of the portal data folder with `products.json`
  removed or with the product taken out of `products.json`, and in a data folder made only by the command-line
  tool, the command-line `approve` and `breakdown` answered as on `main`, from the team and approval rule kept in
  the grooming record.
- Unusable `products.json`. When `products.json` was not valid JSON, did not hold a list of products, or held a
  product record that is not valid, the command-line `approve` answered exit 1 `registry_file_unreadable:
  products.json in the data folder cannot be used, so the current team is unknown. Nothing was approved.`, and the
  `breakdown` answered exit 1 `registry_file_unreadable: products.json in the data folder cannot be used, so the
  current team is unknown. Nothing was broken down.`, without the file path, where `main` used the team and
  approval rule kept in the grooming record. When the product's `<product>.config.json` was not valid JSON, they
  answered exit 1 `config_file_unreadable: <product>.config.json in the data folder cannot be used, so the current
  approval rule is unknown. Nothing was approved.` (or `Nothing was broken down.`), without the file path, and
  recorded no approval.

The command-line tool has no sign-in, so who may run `approve` is unchanged: an approval by someone not on the
current team is recorded but does not count, as on `main`, where the portal refuses that person with 404
`product_not_found`. The portal tests add 7 cases; the 4 cases for a team, role or approval rule change and the
case for a `products.json` or config file that cannot be used fail on `main` at `d32e637`.

Still open: an approval recorded by the grooming command-line tool's `approve` on a portal data folder is kept in
the grooming record (`grooming/<product>.json`) but not in `approvals.json`, so after a portal restart
`GET /api/products/:id/items/epic-<n>/approvals` does not list it, although the portal's breakdown counts it. The
small-work, deploy-freeze and review-round routes still work with no sign-in. A grooming file that is not valid
JSON answers HTTP 500 `error` with the JSON parser's message. A write that fails, such as a data folder that cannot
be written, answers HTTP 500 whose message includes the file path on disk.

## The grooming command-line tool's approve keeps its approval in approvals.json

"Grooming records and recorded approvals survive a portal restart" above keeps the portal's grooming items and the
approvals recorded on them in `approvals.json` in the portal data folder, and the portal's `GET
/api/products/:id/items/epic-<n>/approvals` lists the approvals kept there. The grooming command-line tool's
`approve --product <id> --epic <n> --actor <handle> --role <role> --instruction <text> --data <dir>` reads and
writes the same data folder, but it keeps the epic and epic map approvals it records only in the product's grooming
record (`grooming/<product>.json`), not in `approvals.json`.

Checked on December 21, 2026 at about 10:26 AM MST on `main` at `c767aae`, with the portal started as it runs, with
no factory configured and the development sign-in on:

- Portal data folder, command-line `approve`. Pantry List was registered through the portal with `pat.po` (product
  owner) and `tl.lee` (tech lead), and its grooming was proposed (201). `approvals.json` then held the items `epic-1`
  and `map-1` with no approvals. The portal was stopped, and the command-line `approve --product pantry-list --epic 1
  --actor pat.po --role product_owner` answered exit 0 with the epic and map approvals counted. After that, the
  grooming record held `pat.po`'s approval on `epic-1` and on `map-1`, but `approvals.json` still held no approvals.
  The portal was started again: `GET /api/products/pantry-list/items/epic-1/approvals` and `GET
  /api/products/pantry-list/items/map-1/approvals` answered 200 with `approvals` empty, while `POST
  /api/products/pantry-list/grooming/epics/1/breakdown` answered 200 `broken_down`. After that breakdown,
  `approvals.json` held `pat.po`'s approval on `epic-1` and on `map-1`, `GET .../items/epic-1/approvals` listed it,
  and it was still listed after another restart.
- Reverse direction, portal approve then command-line `breakdown`. After the portal's approve as `pat.po` (201),
  both `approvals.json` and the grooming record held `pat.po`'s approval on `epic-1` and on `map-1`. The portal was
  stopped, and the command-line `breakdown` answered exit 0 `broken_down`. After a restart, `GET
  .../items/epic-1/approvals` and `GET .../items/map-1/approvals` listed the approval.
- Data folder made only by the command-line tool (`propose --product pantry-list --team <team.yaml> --data <dir>`).
  The command-line `approve` as `pat.po` answered exit 0, the approval was kept in the grooming record, no
  `approvals.json` was made, and the command-line `breakdown` answered exit 0.
- `approvals.json` not valid JSON. In a copy of the portal data folder where `approvals.json` was replaced with
  `{ not json`, the command-line `approve` as `pat.po` answered exit 0 and kept the approval in the grooming record,
  the command-line `breakdown` answered exit 0, and `approvals.json` was left as it was. The portal did not start on
  that folder and stopped with one message saying `approvals.json` cannot be read as JSON.

The intended behavior:

1. When the data folder has an `approvals.json`, an approval recorded by the command-line `approve` is kept in
   `approvals.json` as well as in the grooming record, the same way an approval recorded by the portal is kept, so
   after a portal restart `GET /api/products/:id/items/epic-<n>/approvals` and `GET
   /api/products/:id/items/map-<n>/approvals` list it and agree with the portal's breakdown. Approvals already kept
   in `approvals.json`, for this product or any other, are kept as they are.
2. When the data folder has no `approvals.json`, as in a data folder made only by the command-line tool, the
   command-line `approve` keeps the approval in the grooming record only and does not make an `approvals.json`, as
   before.
3. When the data folder has an `approvals.json` that cannot be read, is not valid JSON, or does not hold the
   approvals the portal keeps, the command-line `approve` fails closed: it exits 1, records no approval in the
   grooming record or in `approvals.json`, leaves `approvals.json` unchanged, and prints one plain message that names
   `approvals.json`, not the file path, with no stack trace. When `approvals.json` cannot be written, it fails closed
   the same way, records no approval, and loses no approval already kept.
4. When the portal later loads a product's grooming record, it takes from that record only approvals for items that
   have none in `approvals.json`, as before, so an approval the command-line tool recorded before this change is
   still taken up then. The reverse direction, a portal approval followed by the command-line `breakdown`, answers as
   before. The other command-line actions are not changed by this.

On this branch, run on December 21, 2026 at about 10:30 AM MST in the same way, on the same cases:

- Portal data folder, command-line `approve`. The command-line `approve --product pantry-list --epic 1 --actor
  pat.po --role product_owner` answered exit 0 with the epic and map approvals counted, as on `main`. After that,
  `approvals.json` held `pat.po`'s approval on `epic-1` and on `map-1`, as did the grooming record, where on `main`
  at `c767aae` `approvals.json` held no approvals. The portal was started again: `GET
  /api/products/pantry-list/items/epic-1/approvals` and `GET /api/products/pantry-list/items/map-1/approvals`
  answered 200 and listed `pat.po`'s approval, where on `main` both answered 200 with `approvals` empty. `POST
  /api/products/pantry-list/grooming/epics/1/breakdown` answered 200 `broken_down`, and the approval was still
  listed after another restart, as on `main`. When `approvals.json` also held another product's approval, that
  approval was kept unchanged.
- Reverse direction, portal approve then command-line `breakdown`. The command-line `breakdown` answered exit 0
  `broken_down`, and after a restart `GET .../items/epic-1/approvals` and `GET .../items/map-1/approvals` listed
  `pat.po`'s approval, as on `main`.
- Data folder made only by the command-line tool. The command-line `approve` as `pat.po` answered exit 0, the
  approval was kept in the grooming record, no `approvals.json` was made, and the command-line `breakdown` answered
  exit 0, as on `main`.
- `approvals.json` not valid JSON. The command-line `approve` as `pat.po` answered exit 1 `approvals_file_unreadable:
  approvals.json in the data folder cannot be used, so recorded approvals cannot be read from it. Nothing was
  approved.`, and the command-line `breakdown` answered exit 1 with the same message ending `Nothing was broken
  down.`, without the file path and without a stack trace; no approval was recorded in the grooming record, and
  `approvals.json` was left as it was. On `main`, both answered exit 0 and the approval was kept in the grooming
  record only. An `approvals.json` that is valid JSON but does not hold a products object, or holds an entry that is
  not items and approvals, or is a directory, answered the same exit 1. The portal still does not start on that
  folder.
- `approvals.json` cannot be written. With the data folder read-only, or with `approvals.json.tmp` a directory, the
  command-line `approve` answered exit 1 `approvals_file_unwritable: approvals.json in the data folder could not be
  written, so the recorded approvals were not kept. Nothing was approved.`, without the file path and without a
  stack trace; no approval was recorded in the grooming record, and `approvals.json` was left unchanged. On `main`,
  `approve` did not write `approvals.json`, so with the data folder read-only it answered exit 0 and kept the
  approval in the grooming record only.

The portal tests add 6 cases; the case for a portal data folder, the case for other products' approvals, and the
cases for an `approvals.json` that cannot be used or written fail on `main` at `c767aae`.

## A running portal lists approvals the grooming command-line tool records without a restart

"The grooming command-line tool's approve keeps its approval in approvals.json" above keeps an approval recorded by
the command-line `approve` on a portal data folder in `approvals.json` too, so after a portal restart the portal's
`GET /api/products/:id/items/epic-<n>/approvals` lists it. The portal reads `approvals.json` once, when it starts,
and keeps the items and recorded approvals in memory. When the command-line `approve` records an approval while
the portal is running, `approvals.json` holds it, but the running portal still answers from what it read at start,
until it is restarted. Its review also found that a later write by the running portal can write that older copy
back over `approvals.json`, so the command-line approval is lost from `approvals.json`.

Checked on December 21, 2026 at about 10:53 AM MST on `main` at `8910548`, with the portal started as it runs, with
no factory configured and the development sign-in on (cold: the portal was restarted after the grooming was
proposed, so it had not read that product's grooming record yet; warm: the portal that proposed the grooming kept
running, so it held that record):

- Command-line `approve` while the portal runs, then nothing else. Pantry List was registered through the portal
  with `pat.po` (product owner) and `tl.lee` (tech lead), and its grooming was proposed. The command-line `approve
  --product pantry-list --epic 1 --actor pat.po --role product_owner` answered exit 0, and `approvals.json` then
  held `pat.po`'s approval on `epic-1` and on `map-1`. The running portal's `GET
  /api/products/pantry-list/items/epic-1/approvals` and `GET /api/products/pantry-list/items/map-1/approvals`
  answered 200 with `approvals` empty, cold and warm. After a restart, both listed `pat.po`'s approval.
- Then the portal's epic approve as `tl.lee`. Cold: 201, and both lists showed `pat.po` and `tl.lee`. Warm: 201,
  but both lists showed only `tl.lee`, and `approvals.json` and the grooming record held only `tl.lee`'s approval;
  `pat.po`'s command-line approval was lost.
- Then the portal's item approve `POST /api/products/pantry-list/items/epic-1/approvals` as `tl.lee`. Cold and
  warm: 201, `GET .../items/epic-1/approvals` listed only `tl.lee`, `GET .../items/map-1/approvals` listed nothing,
  and `approvals.json` held only `tl.lee`'s approval on `epic-1`; `pat.po`'s command-line approvals were lost from
  `approvals.json`, while the grooming record still held them.
- Then `GET /api/products/pantry-list/grooming`. Cold: 200, and both lists then showed `pat.po`, because loading the
  grooming record took the approval from it. Warm: 200, and both lists still showed nothing until a restart.
- Then the portal's breakdown. Cold: 200 `broken_down`. Warm: 409 `epic_unapproved`, although `approvals.json` held
  `pat.po`'s approval.
- Then the portal proposes the grooming again. Cold and warm: 201, and `approvals.json` and the grooming record
  held no approvals afterwards; `pat.po`'s command-line approval was lost. When the portal itself had recorded the
  approval, proposing again kept it.
- Then the portal's `PUT /api/products/pantry-list/items/epic-1` with version 2. Cold and warm: 200, and
  `approvals.json` held no approvals afterwards; `pat.po`'s command-line approvals were lost from `approvals.json`.
  When the portal itself had recorded the approval, the version change kept it.
- Command-line `approve` and command-line `breakdown` while the portal runs, then the portal's epic approve as
  `tl.lee`. Cold: the breakdown stayed in the grooming record. Warm: the portal's approve wrote its older copy of
  the grooming record back, and the breakdown was lost from the grooming record, also after a restart.
- The reverse direction: the portal's epic approve as `pat.po` (201), then the command-line `approve` as `tl.lee`.
  The command-line `approve` answered exit 1 because the approval rule needs only the product owner, but it
  recorded `tl.lee`'s approval; `approvals.json` held both approvals, and the running portal listed only `pat.po`
  until a restart.
- Another product in the same data folder kept its approvals unchanged.

The same cases were run in factory sign-in mode, with a local factory fake, with the same results.

The intended behavior:

1. A running portal lists an approval the command-line `approve` records while it runs, without a restart: `GET
   /api/products/:id/items/epic-<n>/approvals` and `GET /api/products/:id/items/map-<n>/approvals` list it, and the
   portal's breakdown counts it, the same as after a restart.
2. A later write by the running portal keeps approvals the command-line tool recorded, in `approvals.json` and in
   the grooming record, and keeps a breakdown the command-line `breakdown` recorded; it does not write an older
   copy back over them. A write by the command-line tool keeps approvals the portal recorded.
3. Recorded approvals are not removed by this change, and none is listed twice or brought back after it was
   removed. Other products in the same data folder are unchanged.
4. A data folder made only by the command-line tool, which has no `approvals.json`, works as before. An
   `approvals.json` that cannot be read still stops the portal at start as before, and if it becomes unreadable
   while the portal runs, the portal fails closed on the grooming and approval routes without the file path.

On this branch, run on December 21, 2026 at about 11:09 AM MST in the same way, on the same cases, cold and warm:

- Command-line `approve` while the portal runs, then nothing else. The command-line `approve` answered exit 0, and
  the running portal's `GET /api/products/pantry-list/items/epic-1/approvals` and `GET
  /api/products/pantry-list/items/map-1/approvals` answered 200 and listed `pat.po`'s approval without a restart,
  where on `main` at `8910548` both answered 200 with `approvals` empty.
- Then the portal's epic approve as `tl.lee`. 201, and both lists showed `pat.po` and `tl.lee`; `approvals.json` and
  the grooming record held both approvals, where on `main`, warm, they held only `tl.lee`'s approval.
- Then the portal's item approve on `epic-1` as `tl.lee`. 201, `GET .../items/epic-1/approvals` listed `pat.po` and
  `tl.lee`, `GET .../items/map-1/approvals` listed `pat.po`, and `approvals.json` kept both, where on `main`
  `approvals.json` held only `tl.lee`'s approval on `epic-1`.
- Then `GET /api/products/pantry-list/grooming`. 200, and both lists showed `pat.po`, where on `main`, warm, both
  lists showed nothing until a restart.
- Then the portal's breakdown. 200 `broken_down`, where on `main`, warm, it answered 409 `epic_unapproved`.
- Then the portal proposes the grooming again. 201, and `approvals.json` and the grooming record kept `pat.po`'s
  approval, where on `main` both held no approvals afterwards.
- Then the portal's `PUT /api/products/pantry-list/items/epic-1` with version 2. 200, and `approvals.json` kept
  `pat.po`'s approvals, where on `main` it held no approvals afterwards.
- Command-line `approve` and command-line `breakdown` while the portal runs, then the portal's epic approve as
  `tl.lee`. The breakdown stayed in the grooming record, and the running portal's `GET
  /api/products/pantry-list/grooming` showed it, where on `main`, warm, the breakdown was lost from the grooming
  record.
- The reverse direction: the portal's epic approve as `pat.po` (201), then the command-line `approve` as `tl.lee`
  (exit 1, `role tech_lead is not required by the product approval rule`, recorded). The running portal listed
  `pat.po` and `tl.lee` without a restart, where on `main` it listed only `pat.po` until a restart.
- Concurrent writes. 12 rounds of five writes started together (the command-line `approve` as `pat.po`, the
  portal's epic approve as `tl.lee` and the portal's item approve on `map-1` as `pat.po` for Pantry List, and the
  command-line `approve` as `pat.po` and the portal's item approve on `epic-1` as `tl.lee` for Second) left all 24
  approvals on `epic-1` and all 36 on `map-1` of Pantry List, in `approvals.json` and in the grooming record, and
  all 24 on `epic-1` of Second, cold and warm, and no command-line `approve` failed. On `main`, run the same way,
  only 12 or 13 approvals were left on `epic-1` and 24 or 25 on `map-1` of Pantry List, and in some runs a
  command-line `approve` answered exit 1 `approvals_file_unwritable`.
- `approvals.json` replaced with `{ not json` while the portal runs. `GET .../items/epic-1/approvals` and the
  portal's epic approve answered 500 `approvals_file_unreadable` ("approvals.json in the data folder cannot be
  used, so recorded approvals cannot be read from it."), without the file path; `approvals.json` was left as it
  was, and the portal kept running. On `main`, the GET answered 200 with `approvals` empty, and the epic approve
  answered 201 and wrote `approvals.json` again from what the portal held in memory.
- A data folder made only by the command-line tool: `propose`, `approve`, `list` and `breakdown` answered exit 0,
  and no `approvals.json` and no lock file were made, as on `main`. No lock file was left in the portal data
  folders either.
- Another product in the same data folder kept its approvals unchanged, as on `main`.

The same cases were run in factory sign-in mode, with a local factory fake, with the same results.

The portal tests add 14 cases; 11 of them fail on `main` at `8910548`.

### Review: a lock held past the wait is answered plainly, without the file path

The review of this branch on December 21, 2026 found that when `approvals.json.lock` was held by another live
process for longer than the portal waits (15 seconds), a portal write (the epic approve, the item approve, or the
item version change) answered 500 `EEXIST` with the message `EEXIST: file already exists, open '<data
folder>/approvals.json.lock'`, which names the lock file's path on disk. Nothing was recorded, and the lock was
left to the process that held it. The grooming command-line tool's `approve` in the same situation answered exit 1
`approvals_file_unwritable`, without the path.

The intended behavior: a portal write that cannot get `approvals.json.lock` within the wait answers 500
`approvals_lock_timeout` with a plain message that says the approvals are being changed by another process and to
try again, without the file path, and records nothing.

On this branch, run on December 21, 2026 at about 12:00 PM MST, with `approvals.json.lock` held by another live
process for longer than 15 seconds: the portal's epic approve, item approve and item version change each answered 500
`approvals_lock_timeout` ("the approvals in the data folder are being changed by another process; nothing was
recorded. Try again."), without the file path, and `approvals.json` was unchanged. The grooming command-line tool's
`approve` in the same situation answered exit 1 with the same `approvals_lock_timeout` message, without the path,
where before it answered exit 1 `approvals_file_unwritable`. After the process holding the lock was stopped, the
lock it left was removed and the next portal write answered 201. The same results were seen in development sign-in
and in factory sign-in mode, with a local factory fake.

Since December 27, 2026 the running portal waits up to 3 seconds for the lock instead of 15, never holding up its thread (December 28), and answers other requests
meanwhile. The grooming command-line tool still waits up to 15 seconds.

## A damaged file is named, never quoted

When a file the portal keeps is not valid JSON, no answer and no start-up message quotes what is in it. The JSON parser's own
message does, and the file may hold what the person asking may not see. The file is left as it is.

- Most files: HTTP 500 with the code `data_file_damaged`, naming the file without the path of the data folder, for example
  `map-locks/shop.json` or `environments/shop/infra/test.json`. `parseDataFile` in `thanos/src/damaged-file.ts` reads them,
  in the portal and in Thanos.
- Grooming records and a running portal's approvals keep their own codes (`grooming_file_unreadable`,
  `approvals_file_unreadable`).
- A file the portal cannot start without stops the start. That message is for whoever runs the portal, and has the full path.

Tests: `portal/test/damaged-file.test.ts`.

## A portal error when the data folder cannot be written or read leaves out the file path

Since December 27, 2026 every one of these files is replaced through a temporary file, so none is written directly any
more, and each product's drafts are in `drafts/<product>/drafts.json`. The answers below are the same.

Earlier fixes made portal errors leave out file paths on disk: an `approvals.json` that cannot be read is answered
with 500 `approvals_file_unreadable` without the path, and a write that cannot get `approvals.json.lock` within the
wait is answered with 500 `approvals_lock_timeout` without the lock file path. The sections above still list as open
that a write that fails, such as a data folder that cannot be written, answers HTTP 500 whose message includes the
file path on disk. The review of #166 also noted that when the data folder is read-only, the portal's error includes a
file path on disk.

Checked on December 21, 2026 at about 12:45 PM MST on `main` at `13fa471`, with the portal started as it runs, with
no factory configured and the development sign-in on. Pantry List was registered through the portal with `pat.po`
(product owner) and `tl.lee` (tech lead), and its grooming was proposed. "Before start": the data folder was made
read-only (folders 555, files 444) before the portal started. "While running": the portal had loaded the grooming
first, and then the data folder was made read-only.

- Read-only data folder, before start: registering a product answered 500 `EACCES` ("EACCES: permission denied,
  open '<data folder>/products.json.<pid>.<id>.tmp'"). Proposing the grooming, the epic approve, the item approve
  on `epic-1`, `PUT /api/products/pantry-list/items/epic-1` with version 2, the breakdown
  (`POST /api/products/pantry-list/grooming/epics/1/breakdown`) and `GET /api/products/pantry-list/grooming` each
  answered 500 `EACCES` ("EACCES: permission denied, open '<data folder>/approvals.json.tmp'"). `GET
  /api/products/pantry-list/items/epic-1/approvals` answered 200. The files in the data folder were unchanged, and
  the portal kept running.
- Read-only data folder, while running: the same answers, except that the breakdown answered 409
  `epic_unapproved` (epic 1 is not approved) and `GET /api/products/pantry-list/grooming` answered 200.
- Other failed writes, while the portal runs: with `approvals.json.tmp` made a directory, proposing the grooming,
  the epic approve, the item approve, the item version change, the breakdown and `GET
  /api/products/pantry-list/grooming` each answered 500 `EISDIR` ("EISDIR: illegal operation on a directory, open
  '<data folder>/approvals.json.tmp'"), and registering a product answered 201. With the `grooming` folder made
  read-only, proposing the grooming and the epic approve answered 500 `EACCES` ("EACCES: permission denied, open
  '<data folder>/grooming/pantry-list.json.tmp'").
- A file that cannot be read: with the grooming record `grooming/pantry-list.json` made unreadable (mode 000)
  before the portal started, `GET /api/products/pantry-list/grooming` and the epic approve answered 500 `EACCES`
  ("EACCES: permission denied, open '<data folder>/grooming/pantry-list.json'").
- For comparison, the grooming command-line tool's `approve` and `breakdown` on a read-only portal data folder
  answered exit 1 `approvals_file_unwritable` ("approvals.json in the data folder could not be written, so the
  recorded approvals were not kept."), without the path.

The same cases were run in factory sign-in mode, with a local factory fake, with the same results.

The read-only data folder error and the failed-write error are the same thing: a file system error from Node (such
as `EACCES` or `EISDIR`) that the portal passes on as it is, with the error code as `error` and the operating
system's message, which names the file, as `errors`. A grooming record that cannot be read when the portal first
loads it is passed on the same way.

The intended behavior:

1. When a portal request fails because a file in the data folder cannot be written or read, the portal answers 500
   with a plain message that names no file path on disk, and no stack trace. The status stays 500.
2. A failed write answers 500 `data_folder_unwritable`, saying that a file in the data folder could not be written
   and nothing was recorded. A failed read answers 500 `data_folder_unreadable`, saying that a file in the data
   folder could not be read.
3. Successful requests and other errors are unchanged, including 409 `epic_unapproved`, 200 answers on a read-only
   data folder, `approvals_file_unreadable`, `approvals_lock_timeout` and `grooming_file_unreadable`. The files in
   the data folder stay as they were, and the portal keeps running.

On this branch, run on December 21, 2026 at about 1:06 PM MST in the same way, on the same cases:

- Read-only data folder, before start: registering a product, proposing the grooming, the epic approve, the item
  approve on `epic-1`, the item version change, the breakdown and `GET /api/products/pantry-list/grooming` each
  answered 500 `data_folder_unwritable` ("a file in the data folder could not be written, so the change was not
  recorded. Check that the data folder can be written, then try again."), without the file path, where on `main` at
  `13fa471` each answered 500 `EACCES` with the path. `GET /api/products/pantry-list/items/epic-1/approvals`
  answered 200, as on `main`. The files in the data folder were unchanged, and the portal kept running.
- Read-only data folder, while running: the same, except that the breakdown answered 409 `epic_unapproved` and
  `GET /api/products/pantry-list/grooming` answered 200, as on `main`.
- Other failed writes: with `approvals.json.tmp` made a directory, proposing the grooming, the epic approve, the
  item approve, the item version change, the breakdown and `GET /api/products/pantry-list/grooming` each answered
  500 `data_folder_unwritable`, without the path, where on `main` each answered 500 `EISDIR` with the path;
  registering a product answered 201, as on `main`. With the `grooming` folder made read-only, proposing the
  grooming and the epic approve answered 500 `data_folder_unwritable`, without the path, where on `main` they
  answered 500 `EACCES` with the path.
- A file that cannot be read: with the grooming record made unreadable (mode 000) before the portal started, `GET
  /api/products/pantry-list/grooming` and the epic approve answered 500 `data_folder_unreadable` ("a file in the
  data folder could not be read. Check that the data folder can be read, then try again."), without the path, where
  on `main` they answered 500 `EACCES` with the path. With the grooming record made readable again, `GET
  /api/products/pantry-list/grooming` answered 200.
- After a failed epic approve on a read-only data folder, `GET .../items/epic-1/approvals` listed no approvals. When
  the data folder was writable again, the epic approve as `pat.po` answered 201, the item approve on `map-1` as
  `tl.lee` answered 201, and the breakdown answered 200, before start and while running, as on `main`.
- Other errors were unchanged: a grooming record that is not valid JSON when the portal first loads it answered 500
  `error` with the JSON parser's message (still open), a malformed body answered 400 `invalid_json`, and an unknown
  product answered 404 `product_not_found`. No temporary file or lock file was left in the data folder.

The same cases were run in factory sign-in mode, with a local factory fake, with the same results.

The portal tests add 6 cases (`portal/test/portal-data-folder-errors-hide-paths.test.ts`); 5 of them fail on `main`
at `13fa471`.

Review of this branch (December 21, 2026, about 1:45 PM MST), with the portal started as it runs, found one defect in the
change above, against intended behavior 2:

- Submitting a PRD to Archie, `POST /portal-api/products/pantry-list/prd`, writes `archie-sessions.json` (and then
  `drafts.json`) directly, not through a temporary file. With the data folder made read-only while the portal runs, it
  answered 500 `data_folder_unreadable` ("a file in the data folder could not be read. Check that the data folder can
  be read, then try again."), although the failed operation was a write, where intended behavior 2 says a failed write
  answers 500 `data_folder_unwritable`. On `main` at `13fa471` it answered 500 `EACCES` ("EACCES: permission denied,
  open '<data folder>/archie-sessions.json'"), with the path. The change tells a write from a read by the system call,
  and counts an `open` as a write only when the file is a temporary file (`*.tmp`) or the lock file; a direct write opens
  the file itself. The file path was left out, and the status stayed 500. The same answer was seen in development
  sign-in and in factory sign-in mode, with a local factory fake.

The fix: an `open` that fails is also counted as a write when the error comes from `writeFileSync`, so a failed direct
write answers 500 `data_folder_unwritable`.

Review fix on this branch (December 21, 2026, commit `606ad32` at 2:34 PM MST). The review's first fix told a direct
write from a read by looking for `writeFileSync` in the error's stack trace. That works by default, but with the portal
started with `--stack-trace-limit=0` (no stack traces) the stack is empty, and submitting a PRD, and commenting on a map
once `map-comments/<product>.json` exists, answered 500 `data_folder_unreadable` again on a read-only data folder.

The fix now in the branch does not use the stack trace. Each store that writes its file directly (`archie-sessions.json`,
`drafts.json`, `archie-runs`, `archie-revisions`, `map-revisions`, `map-comments` and `map-locks`) writes through
`writeDataFileSync` (`portal/src/data-folder-write.ts`), which marks the file system error it throws as a write. The
portal answers a marked error with 500 `data_folder_unwritable`. A failed read is never marked, so it still answers 500
`data_folder_unreadable`.

Checked on December 21, 2026 at about 2:20 PM to 2:35 PM MST, with the portal started as it runs:

- Read-only data folder, while running, with a comment already on the map: submitting a PRD, a map comment, the map
  approve and telling Flo to go each answered 500 `data_folder_unwritable`, without the file path, both by default and
  with `--stack-trace-limit=0`. In factory sign-in mode, with a local factory fake, submitting a PRD answered the same.
- With `archie-sessions.json` or `drafts.json` made unreadable (mode 000) while the portal runs, submitting a PRD
  answered 500 `data_folder_unwritable`, because the failed operation is the write of that file. The branch before this
  fix answered `data_folder_unreadable`.
- Reads were unchanged: with the grooming record unreadable before the portal started, `GET
  /api/products/pantry-list/grooming` answered 500 `data_folder_unreadable`; with `map-revisions/pantry-list.json`,
  `fleet-settings.json` or the product config unreadable, the requests that read them answered 500
  `data_folder_unreadable`; `approvals.json` unreadable while running answered 500 `approvals_file_unreadable`. None
  included the file path.
- The earlier cases gave the same answers as before this fix, in development sign-in and in factory sign-in mode: the
  read-only data folder before start and while running, `approvals.json.tmp` made a directory, the `grooming` folder
  read-only, and the other errors (`invalid_json`, `product_not_found`, `epic_unapproved`, `grooming_file_unreadable`,
  `approvals_lock_timeout`). `main` at `13fa471` showed a file path in 20 responses per sign-in mode in these cases;
  this branch showed none.
- With `approvals.json` unreadable before the portal started, the portal stopped with exit 1, as on `main`.
- The portal tests add 3 cases; the two for submitting a PRD and commenting on a map (one with `--stack-trace-limit=0`)
  and the read check are skipped as root. As root, 7 of the 9 cases in the file are skipped and 2 pass; as a non-root
  user all 9 pass.

## A grooming record that cannot be read is answered plainly and is not overwritten

The section above, "A portal error when the data folder cannot be written or read leaves out the file path", lists as
still open that a grooming record that is not valid JSON, when the portal first loads it, answers 500 `error` with the
JSON parser's message.

Checked on December 21, 2026 at about 3:04 PM to 3:06 PM MST on `main` at `89c4ccb`, with the portal started as it runs
(`node portal/src/server.ts`), once with no factory configured and the development sign-in on, and once pointed at a
local factory fake with factory sign-in. Pantry List was registered through the portal and its grooming was proposed.
Then its grooming record, `grooming/pantry-list.json` in the data folder, was replaced with content that is not a
grooming record. "After a restart": the portal was stopped and started again after the record was replaced. "While
running": the running portal had loaded the grooming first, and then the record was replaced. Both sign-in modes gave
the same answers.

- The record is not valid JSON (`{ not json`, a record cut off halfway, or an empty file). After a restart, `GET
  /api/products/pantry-list/grooming`, the epic approve (`POST /api/products/pantry-list/grooming/epics/1/approve`) and
  the breakdown (`POST /api/products/pantry-list/grooming/epics/1/breakdown`) each answered 500 `error` with the JSON
  parser's message, such as "Expected property name or '}' in JSON at position 2 (line 1 column 3)", "Expected
  double-quoted property name in JSON at position 49 (line 3 column 32)" or "Unexpected end of JSON input". While
  running, the same three requests answered 500 `grooming_file_unreadable` ("the grooming record in the data folder
  cannot be read as JSON"). The grooming command-line tool's `list`, `approve` and `breakdown` exited 1 with `error:`
  and the parser's message.
- The record is valid JSON but not a grooming record (`null`, `[]`, `{"productId":"pantry-list"}`, or
  `{"grooming":{"productId":"pantry-list"}}` with no proposal). After a restart and while running, the same three
  portal requests answered 500 `error` with a JavaScript message, such as "Cannot read properties of null (reading
  'grooming')", "Cannot read properties of undefined (reading 'productId')" or "Cannot read properties of undefined
  (reading 'items')". The command-line tool's `list`, `approve` and `breakdown` exited 1 with `error:` and the same
  message.
- The record is a grooming record for another product (`{"grooming":{"productId":"other-product"}}`). After a
  restart, `GET /api/products/pantry-list/grooming` answered 404 `grooming_not_found`, and the epic approve and the
  breakdown answered 403 `grooming_not_found` ("no grooming for pantry-list"), as if no grooming had been proposed.
  The command-line tool's `list`, `approve` and `breakdown` exited 1 with `grooming_not_found`. While running, the
  portal answered from the copy it had loaded: `GET` answered 200, and the epic approve answered 201 and the breakdown
  200, and each of those two wrote the record again, replacing the other product's record.
- Proposing again overwrote the bad record. `POST /api/products/pantry-list/grooming/propose` with the PRD answered
  201, and the grooming command-line tool's `propose --product pantry-list` exited 0, and in every case above the bad
  record was replaced by a new proposal. Whatever the bad record held, such as a record that could still be repaired,
  was lost.

The intended behavior:

1. When a product's grooming record exists but cannot be used as that product's grooming record (it is not valid JSON,
   or it is valid JSON that is not a grooming record for that product), every portal grooming request that reads it
   answers 500 `grooming_file_unreadable` with one plain message: "the grooming record for this product in the data
   folder cannot be read as a grooming record, so nothing was changed. The record is left as it is." The answer has no
   parser message, no JavaScript message and no file path on disk. This covers `GET /api/products/:id/grooming`, `POST
   /api/products/:id/grooming/propose`, `POST /api/products/:id/grooming/epics/:n/approve` and `POST
   /api/products/:id/grooming/epics/:n/breakdown`, after a restart and while the portal runs.
2. The status stays 500, not a 4xx. The request itself is well formed and the person sending it did nothing wrong; the
   problem is a stored record on the server that the portal cannot use, the same kind of problem as a data folder file
   that cannot be read, which answers 500 `data_folder_unreadable`. A 4xx would tell the caller to change the request,
   and no change to the request can fix the record.
3. The bad record is not overwritten. Proposing again, through the portal or the grooming command-line tool, fails the
   same way and leaves the record byte for byte as it was, so it can be repaired or looked at. Nothing is recorded in
   `approvals.json` by a request that fails this way.
4. The grooming command-line tool's `list`, `approve`, `breakdown` and `propose --product` exit 1 with
   `grooming_file_unreadable:` and the same plain message, without the parser message or the file path, and change
   nothing.
5. A grooming record that names another product is treated the same way, not as "no grooming", and is not replaced.
6. Unchanged: a product with no grooming record still answers 404 `grooming_not_found` on `GET`, and proposing it still
   works. A valid record is read, approved, broken down and proposed again as before. A grooming record that cannot be
   read because of a file system error still answers 500 `data_folder_unreadable`. Access checks come first, as before:
   a request with no sign-in still gets 401, and a signed-in person not on the team still gets the same 404 as before.

On this branch, run on December 21, 2026 at about 3:28 PM MST in the same way, on the same 8 bad records, after a
restart and while running, in development sign-in and in factory sign-in mode with a local factory fake:

- `GET /api/products/pantry-list/grooming`, the epic approve, the breakdown and `POST
  /api/products/pantry-list/grooming/propose` each answered 500 `grooming_file_unreadable` ("the grooming record for
  this product in the data folder cannot be read as a grooming record, so nothing was changed. The record is left as
  it is."), with no parser message, no JavaScript message and no file path, where on `main` at `89c4ccb` they answered
  as listed above.
- The grooming command-line tool's `list`, `approve`, `breakdown` and `propose --product pantry-list` each exited 1 with
  `grooming_file_unreadable:` and the same plain message, with the code printed once.
- After the portal propose and after the command-line tool's propose, the bad record was byte for byte as it was, in
  every case, where on `main` both replaced it with a new proposal. `approvals.json` was unchanged by the failed
  requests.
- A record that names another product answered the same 500 `grooming_file_unreadable` and was left as it was, where on
  `main` it answered 404 or 403 `grooming_not_found` after a restart, and while running was answered from the copy the
  portal had loaded and then replaced.
- Access checks still came first: a request with no sign-in answered 401, and a signed-in person not on the team
  answered 404 on the read and on propose.
- Unchanged: a product with no grooming record answered 404 `grooming_not_found`, proposing it answered 201, proposing
  again over a valid record answered 201, the epic approvals and the breakdown of a valid record worked, and a valid
  record was still read after a restart. A grooming record that cannot be read because of a file system error still
  answered 500 `data_folder_unreadable` without the file path.

The portal tests add 3 cases (`portal/test/grooming-record-unreadable.test.ts`); the 2 bad-record cases fail on `main`
at `89c4ccb`. One case in `portal/test/portal-data-folder-errors-hide-paths.test.ts` that expected 500 `error` for a
grooming record that is not valid JSON now expects 500 `grooming_file_unreadable` without the parser message.

### Review of this branch: a grooming record with no `approvals`, and `approvals` with no `items`

An independent review of this branch at `02d5919` on December 21, 2026, at about 3:42 PM to 3:55 PM MST, found two
records that are still not answered as intended.

Checked with the portal started as it runs (`node portal/src/server.ts`), in development sign-in and in factory sign-in
mode with a local factory fake, after a restart and while running. Pantry List was registered and its grooming proposed,
then its grooming record was changed.

- The record is this product's grooming record, but its `approvals` is missing (the copy of the items and approvals kept
  in the record). On this branch at `02d5919`, as on `main` at `89c4ccb`, `GET /api/products/pantry-list/grooming`, the
  epic approve, the breakdown and propose each answered 500 `error` with the JavaScript message "Cannot read properties
  of undefined (reading 'items')". The grooming command-line tool's `list`, `approve` and `breakdown` exited 1 with
  `error:` and the same message, and its `propose --product pantry-list` exited 1 with `prd_invalid:` and the same
  message. On this branch the record was left as it was; on `main` proposing again replaced it.
- The record is this product's grooming record, and its `approvals` is `{}` (no `items`). The portal read, approved,
  broke down and proposed it, as on `main`. The grooming command-line tool's `list` exited 1 with `error: snapshot.items
  is not iterable`, as on `main`. Its `propose --product pantry-list` exited 1 with `prd_invalid: snapshot.items is not
  iterable` and left the record, where on `main` it exited 0 and replaced the record, because proposing on this branch
  reads the record first so that a bad record is not overwritten.

The intended behavior, in addition to the points above:

7. A grooming record whose `approvals` is missing cannot be read as a grooming record: it is answered like the other
   records that cannot be read, with 500 `grooming_file_unreadable` (command-line tool exit 1 with
   `grooming_file_unreadable:`) and the same plain message, with no JavaScript message, and it is not overwritten.
8. A grooming record whose `approvals` has no `items` or no `approvals` is read as a record with no items or approvals
   kept in it, the way the portal already reads it. The grooming command-line tool's `list` and `propose --product`
   work on it as they do on a record whose `approvals` has `items`.
9. Unchanged: a record written by the portal or the grooming command-line tool always has `approvals` with `items` and
   `approvals`, and is read as before.

Checked after the review fix, on December 21, 2026 at about 3:54 PM to 3:58 PM MST, in the same way, in development
sign-in and in factory sign-in mode with a local factory fake, after a restart and while running:

- A grooming record with no `approvals` copy: `GET /api/products/pantry-list/grooming`, the epic approve, the breakdown
  and propose each answered 500 `grooming_file_unreadable` with the plain message, with no JavaScript message. The
  grooming command-line tool's `list`, `approve`, `breakdown` and `propose --product pantry-list` each exited 1 with
  `grooming_file_unreadable:` and the same plain message. After the portal propose and after the command-line tool's
  propose, the record was byte for byte as it was.
- A grooming record whose `approvals` is `{}`: the portal read (200), approved (201), broke down (200) and proposed (201)
  it. The grooming command-line tool's `list`, `approve`, `breakdown` and `propose --product pantry-list` each exited 0.
- The 8 bad records checked before were answered as before, and records written by the portal and by the grooming
  command-line tool, including after epic approvals and a breakdown, were read as before, after a restart and while
  running. A grooming record that is a directory, or that cannot be read because of file permissions, still answered 500
  `data_folder_unreadable` without the file path.

The portal tests add 2 cases for this review fix in `portal/test/grooming-record-unreadable.test.ts`, both of which fail
on `02d5919`. After the fix, the portal suite passed 733 of 733, installer 124 of 124, fleet 73 of 73, QA 30 of 30 and
Thanos 25 of 25, and the portal, installer and QA typechecks passed.

Still open, not changed by this branch: the grooming command-line tool prints the file path on disk when a grooming
record cannot be read because of a file system error, such as `cli list` exiting 1 with `EACCES: EACCES: permission
denied, open '<data folder>/grooming/pantry-list.json'` and `cli propose` with `prd_invalid:` and the same error. The
portal answers that case 500 `data_folder_unreadable` without the path. A record with no `breakdowns` is answered as
unreadable on this branch, where on `main` the portal read, approved and broke it down; neither the portal nor the
command-line tool writes a record without `breakdowns`.

## List only a product's own maps

The GA intent map drawn on December 20, 2026 with the intent-map skill at `14bf61e` has, in Epic 2
("Set up and configure the fleet in the guided chat"), the demo "List only a product's own maps". Its value
statement: "A product team sees the maps Archie made for their product, not the fleet's sample onboarding maps."
Its demo line: "Open the maps list of a newly registered product and of a product whose PRD Archie mapped." Its
observable: "In the browser, open the maps list of a newly registered product and see that it lists no maps and says
none are published yet; open the maps list of a product Archie mapped and see only that product's initiative and
epic maps." Its acceptance criteria: "No product lists the fleet sample onboarding maps." and "A product's maps
list shows only maps made for that product."

Checked on December 21, 2026 at about 4:08 PM MST on `main` at `75c0a5d`, with the portal started as it runs
(`node portal/src/server.ts`), once with no factory configured and the development sign-in on, and once pointed at a
local factory fake with factory sign-in. Two products were registered through the portal, Pantry List and Recipe Box.
The maps list of a product is `GET /ui/products/<id>/maps`. Then the Pantry List PRD was submitted for Pantry List.
With the factory fake, submitting it woke Archie in the fake factory, and the fake run finished with an initiative map
and 7 epic maps (the GA intent maps), which the portal stored as Pantry List's draft revision 1 from Archie in the
factory. With no factory configured, the portal's local stand-in drafted 1 epic map for Pantry List. Recipe Box had no
PRD submitted. Both sign-in modes gave the same lists, apart from the maps drafted for Pantry List.

- Recipe Box, newly registered, with no maps of its own: the maps list answered 200 and listed the 6 fleet sample
  onboarding maps from `packages/map-design-system/examples/onboarding-maps`: "Small ad hoc work (#17)",
  "Grooming: PRD to approved epics and maps (#18)", "Flo-led product portal setup (#25)", "Product Portal
  engagement loop (#40)", "Map design system and sdlc-map CLI (#42)" and "Product onboarding and planning". The
  page did not say that none are published yet. Each sample map also opened by its own address, for example
  `/ui/products/recipe-box/maps/epic-18-grooming` answered 200.
- Pantry List, newly registered, before its PRD was submitted: the same 6 sample maps.
- Pantry List, after Archie in the factory mapped its PRD (factory sign-in): the maps list listed the 6 sample maps
  first, then Pantry List's own maps: "BCL Fleet to GA" (the initiative map) and its 7 epic maps, "Install the fleet
  on a factory in AWS or in GCP" through "Pass the GA acceptance test with Pantry List".
- Pantry List, after the local stand-in drafted its map (development sign-in): the 6 sample maps, then "A household
  can keep its pantry list on a website (#1)".
- After a portal restart, the lists were the same.
- There is no JSON API that lists a product's maps (`GET /api/products/<id>/maps` answered 404 `not_found`) and no
  command-line tool that lists them. The drafts page of a product lists only that product's draft maps.
- Access checks: a request with no sign-in answered 401, and a signed-in person not on the team answered 404.

The cause is in `portal/src/maps/resolve.ts`: `listProductMaps` starts from `listCatalogMaps()`, which reads the
fleet sample onboarding maps, and then adds the product's own maps from its stored draft.

The intended behavior, and the decisions made for it:

1. A product's maps list (`GET /ui/products/<id>/maps`) shows only maps made for that product: the initiative map,
   when there is one, and the epic maps stored for that product from a submitted PRD. That includes maps Archie
   published in the factory, and maps the portal's local stand-in drafted when no factory is configured, because
   those are made for that product too.
2. The fleet sample onboarding maps are not listed for any product, whether or not the product has maps of its own.
   They stay in the repository as examples for the map design system and the `sdlc-map` command-line tool.
3. A product with no maps of its own lists no maps, and its maps list says "No maps are published yet." This covers
   a newly registered product, and a product whose PRD was submitted but whose Archie run has not published a map.
4. Maps made for one product are not listed for another product.
5. Opening a map by its own address is not changed by this demo: a map made for the product opens as before, and a
   fleet sample onboarding map opened by its own address, such as `/ui/products/<id>/maps/epic-18-grooming`, still
   opens. The demo and its acceptance criteria are about what the maps list shows, and existing portal tests use the
   sample maps by their own addresses to check comments, revisions, approval and telling Flo to go. Whether those
   addresses should also stop opening sample maps is left open.
6. Unchanged: the maps list is still only for the product's team. A request with no sign-in still gets 401, and a
   signed-in person not on the team still gets 404. The list still shows a locked epic map's locked revision, and the
   maps are still kept across a portal restart.

On this branch, run on December 21, 2026 at about 4:13 PM MST in the same way, with the same two products, in
development sign-in and in factory sign-in mode with a local factory fake:

- Recipe Box, newly registered, with no maps of its own: the maps list answered 200, listed no maps, and said "No maps
  are published yet.", where on `main` at `75c0a5d` it listed the 6 fleet sample onboarding maps and did not say so.
  Pantry List, newly registered, was the same.
- Pantry List, after its PRD was submitted and while Archie in the factory was still running: the maps list listed no
  maps and said "No maps are published yet.", where on `main` it listed the 6 sample maps.
- Pantry List, after Archie in the factory mapped its PRD (factory sign-in): the maps list listed only Pantry List's
  own maps: "BCL Fleet to GA" (the initiative map) and its 7 epic maps, "Install the fleet on a factory in AWS or in
  GCP" through "Pass the GA acceptance test with Pantry List". None of the 6 sample maps was listed, where on `main`
  the 6 sample maps were listed first.
- Pantry List, after the local stand-in drafted its map (development sign-in): the maps list listed only "A household
  can keep its pantry list on a website (#1)", where on `main` it listed the 6 sample maps first.
- Recipe Box, while Pantry List had maps of its own: the maps list listed no maps and said "No maps are published
  yet.", so Pantry List's maps were not listed for Recipe Box.
- After a portal restart, the lists were the same.
- Unchanged: each of Pantry List's own maps still opened by its own address (200). A fleet sample onboarding map opened
  by its own address, such as `/ui/products/recipe-box/maps/epic-18-grooming`, still answered 200, as decided in point
  5. `GET /api/products/<id>/maps` still answered 404 `not_found`. A request with no sign-in still answered 401, and a
  signed-in person not on the team still answered 404.

The portal tests add 5 cases (`portal/test/product-own-maps.test.ts`); 4 of them fail on `main` at `75c0a5d`, and the
fifth checks the unchanged access and the sample map opened by its own address. On this branch, the portal suite passed
738 of 738, installer 124 of 124, fleet 73 of 73, QA 30 of 30 and Thanos 25 of 25, and the portal, installer and QA
typechecks passed. An earlier portal run had 1 failure in a grooming command-line test
(`grooming-cli-approve-breakdown-current-team.test.ts`, `ENOENT` removing a `products.json` that was not there); that
file passed 7 of 7 when run alone, and the portal suite passed on the rerun.

Still open, not changed by this branch: a fleet sample onboarding map still opens by its own address under any
product, such as `/ui/products/<id>/maps/epic-18-grooming`, and can be commented on, revised and approved there, as on
`main`. The maps list no longer links to it.

## Open only a product's own maps by address, and link a product page to its maps list

This closes two gaps left open by "List only a product's own maps" (PR #170), part of the Epic 2 demo of the same name
in the GA intent map drawn on December 20, 2026: a product team sees the maps Archie made for their product, not the
fleet's sample onboarding maps.

1. **Sample maps opened by their own address.** PR #170 left this open: a fleet sample onboarding map still opened by
   its own address under any product, such as `/ui/products/<id>/maps/epic-18-grooming`, and could be commented on,
   revised and approved there.
2. **A newly registered product page has no link to its maps list.** The product page (`GET /ui/products/<id>`)
   links to the maps list (`/ui/products/<id>/maps`) only inside the "Draft from Archie" card, which is shown only
   after Archie, or the local stand-in, has published a draft. Someone who has just registered a product has no way
   from the product page to its maps list.

Checked on December 21, 2026 at about 7:21 PM MST on `main` at `5516135`, with the portal started as it runs
(`node portal/src/server.ts`), with no factory configured and the development sign-in on. Two products were registered
through the portal, Pantry List and Recipe Box, and the Pantry List PRD was submitted, which the local stand-in mapped
as Pantry List's epic map `epic-1`.

- Recipe Box, newly registered: its product page answered 200 and had no link to its maps list. Pantry List's product
  page, after its draft was published, linked to `/ui/products/pantry-list/maps` ("Review, comment, and approve the
  maps").
- Recipe Box, with no maps of its own: each of the 6 fleet sample onboarding maps opened by its own address under
  Recipe Box, `/ui/products/recipe-box/maps/epic-17-small-work`, `epic-18-grooming`, `epic-25-portal-setup`,
  `epic-40-engagement-loop`, `epic-42-map-design-system` and `initiative-onboarding-planning`, and each answered 200.
- Under both products, the sample map `epic-40-engagement-loop` also answered on its other addresses: its revision
  page `/ui/products/<id>/maps/epic-40-engagement-loop/revisions/1` answered 200, reading its comments
  (`GET /api/products/<id>/maps/epic-40-engagement-loop/comments`) answered 200, adding a comment (POST) answered 201,
  reading its revisions answered 200, approving it answered 201, and telling Flo to go answered 200. Sending comments
  to Archie answered 409, because the sample map had just been approved and locked. So a sample map could be reviewed,
  commented on, approved and handed to Flo under a product it was not made for.
- Pantry List's own map `epic-1` opened under Pantry List (200) and its revision page answered 200. Under Recipe Box,
  `/ui/products/recipe-box/maps/epic-1` and its comments answered 404, so one product's own maps were not served
  under another product.
- Access checks: a sample map address with no sign-in answered 401, and a signed-in person not on the team answered
  404.

The cause of the first gap is in `portal/src/maps/resolve.ts`: `resolveProductMap`, which the map page, revision
pages, comments, revisions, approval, telling Flo to go and sending comments to Archie all use to find a map, first
looks the map id up among the fleet sample onboarding maps (`getCatalogMap`), and only then in the product's stored
draft. The cause of the second is in `portal/src/ui/intake.ts`: `productPage` shows the maps list link only in the
draft card.

The intended behavior, and the decisions made for it:

1. A product's map addresses serve only maps made for that product: its initiative map, when there is one, and its
   epic maps stored from a submitted PRD, whether Archie in the factory or the local stand-in made them. This covers
   the map page (`GET /ui/products/<id>/maps/<map>`), its revision pages
   (`GET /ui/products/<id>/maps/<map>/revisions/<n>`), and the map's API addresses for comments, revisions, approval,
   telling Flo to go and sending comments to Archie.
2. A fleet sample onboarding map opened by its own address under any product, such as
   `/ui/products/<id>/maps/epic-18-grooming`, answers 404 not found, on the page, its revision pages and its API
   addresses. The sample maps stay in the repository as examples for the map design system and the `sdlc-map`
   command-line tool. There is no separate demo or sample-mode address in the portal that serves them, so none is
   kept.
3. A map made for one product is not served under another product, as on `main`.
4. Unchanged: a request with no sign-in still gets 401, and a signed-in person not on the team still gets 404, before
   the map is looked up. A product's own maps still open, and can still be commented on, revised, approved and handed
   to Flo, as before. The maps list is unchanged from PR #170.
5. Every product page (`GET /ui/products/<id>`) has a clear link to that product's maps list
   (`/ui/products/<id>/maps`), whether or not the product has a draft yet, so someone who has just registered a
   product can open its maps list from the product page. The link in the draft card stays.

Existing portal tests that used a fleet sample onboarding map by its address under a product, to check comments,
revisions, approval and telling Flo to go (`map-comments`, `map-revisions`, `map-approval`, `flow-handoff`,
`installed-agent` and `product-own-maps`), move to a map made for the product: the same sample map content, stored as
the product's own draft as if Archie in the factory had published it, at the product's own map addresses `epic-40`
and `initiative`.

On this branch, run on December 21, 2026 at about 7:28 PM MST in the same way, with the same two products:

- Recipe Box, newly registered: its product page answered 200 and linked to `/ui/products/recipe-box/maps` ("Open this
  product's maps list"), where on `main` at `5516135` it had no link to its maps list. Following the link opened the
  maps list (200), which said "No maps are published yet." Pantry List's product page, after its draft was published,
  had the same link, and kept the draft card's link "Review, comment, and approve the maps".
- Recipe Box, with no maps of its own: each of the 6 fleet sample onboarding maps opened by its own address under
  Recipe Box answered 404, where on `main` each answered 200. The same under Pantry List, which has its own map.
- Under both products, the sample map `epic-40-engagement-loop` answered 404 on its revision page, reading its
  comments, adding a comment, reading its revisions, sending comments to Archie, approving it and telling Flo to go,
  where on `main` the revision page, reading comments and reading revisions answered 200, adding a comment and
  approving answered 201, telling Flo to go answered 200, and sending comments to Archie answered 409.
- Unchanged: Pantry List's own map `epic-1` opened under Pantry List (200), and its revision page answered 200. Under
  Recipe Box, Pantry List's map `epic-1` and its comments answered 404. A sample map address with no sign-in answered
  401, and a signed-in person not on the team answered 404.

The portal tests add 5 cases (`portal/test/product-map-addresses.test.ts`). Run on `main` at `5516135` together with
the changed case in `portal/test/product-own-maps.test.ts`, 4 of those 6 cases failed: the 2 sample-map cases (the
sample maps answered 200), the product page link case (the newly registered product page had no link), and the changed
case in `product-own-maps`, which expected 200 for a sample map opened by its own address and now expects 404. The other
2 new cases check behavior that is unchanged: a product's own maps open, another product's maps answer 404, and access
checks. Earlier portal tests that opened a fleet sample onboarding map by its address under a product now use a map
made for the product (`portal/test/fixtures/own-maps.ts`): `map-comments`, `map-revisions`, `map-approval`,
`flow-handoff` and `installed-agent`.

On this branch at `57fa536`, run one suite after another after `npm ci`, as uid 1000, on December 21, 2026 from
7:28 PM to 7:32 PM MST: the portal suite passed 748 of 748, installer 144 of 144, fleet 73 of 73, Thanos 31 of 31 and
QA 30 of 30, and the portal, installer and QA typechecks passed.
## Check that a signed-in person is on the product team before any other answer on a product's map addresses

This closes a gap left by "Open only a product's own maps by address, and link a product page to its maps list"
(PR #174): a signed-in person who is not on a product's team, such as a member of another product's team, could
learn from the answer that one of that product's epic maps is locked.

Checked on December 21, 2026 at about 9:20 PM MST on `main` at `474630a`, with the portal started in process as it
runs, with no factory configured and the development sign-in on. Two products were registered, Pantry List with
`pat.po` as its product owner, and Recipe Box with `rita.po`. Both had their own maps stored as their draft, as if
Archie in the factory had published them: the initiative map `initiative` and the epic map `epic-40`. `pat.po`
approved and locked Pantry List's `epic-40`.

- **The locked epic map.** `rita.po`, on Recipe Box's team but not on Pantry List's, and `sam.outsider`, on no team,
  sent `POST /api/products/pantry-list/maps/epic-40/comments` and
  `POST /api/products/pantry-list/maps/epic-40/send-to-archie`. Both answered 409 `map_locked` ("this epic map is
  locked"), where the same requests before the lock answered 404 `comment_forbidden`. So the answer told someone
  outside the team that the map exists and is locked. `pat.po`, on the team, also got 409 `map_locked` from both.
- **Other answers given before the team check, on the comments addresses**
  (`/api/products/pantry-list/maps/<map>/comments`):
  - `?revision=0` answered 400 `comment_invalid` to `rita.po` and `sam.outsider`, also for a map that does not
    exist (`epic-99`).
  - `GET .../epic-40/comments?revision=5`, a revision that is not stored, answered 500 `revision_not_found` to
    `rita.po` and `sam.outsider`, and to `pat.po` too.
  - `POST .../initiative/comments` answered 400 `comment_invalid` ("comment target is not on this map") to
    `rita.po` and `sam.outsider`.
- **Tell Flo to go with another method.** `GET` and `PUT /api/products/pantry-list/maps/<map>/go` answered 405
  `method_not_allowed` to everyone, including `rita.po`, `sam.outsider`, a request with no sign-in, and for a map
  that does not exist.
- Already 404 for `rita.po` and `sam.outsider`: the map page and its revision pages, the draft map pages
  (`/ui/products/pantry-list/drafts/maps/<map>`), reading comments, reading revisions, approving and telling Flo
  to go (POST). Other methods on these addresses answered 404 `not_found` to everyone.

The cause is in `portal/src/server.ts`. On the comments addresses, the lock check on POST, the `revision` query
check, looking up the map and the revision, and the comment target check all run before the team check, which for a
POST without a factory configured happens only inside `comments.add`. On sending comments to Archie, the lock check
runs before `comments.unsent`, which checks the team. On `go` with another method, the 405 is answered before
sign-in or the team is looked at.

The intended behavior, and the decisions made for it:

1. On every address of a product's maps, a signed-in person who is not on that product's team gets 404
   `comment_forbidden`, before the map is looked up and before any lock, revision, request body or method check.
   This covers the map page and revision pages, the draft map pages, and the API addresses for comments, revisions,
   approval, telling Flo to go and sending comments to Archie, with every method. Someone outside the team then
   gets the same 404 whether the map exists, does not exist, is locked, or the request is malformed, so the answer
   does not tell them whether another product's map exists or is locked.
2. A request with no sign-in still gets 401 first, as on `main`, except on `go` with a method other than POST,
   which answered 405 before looking at sign-in, and on methods and addresses with no map route, which answered 404 `not_found`; there, no sign-in now gets 401 too.
3. Unchanged for the product's own team: a team member who comments on, or sends comments to Archie for, a locked
   epic map still gets 409 `map_locked`. A team member's other answers stay as on `main`, including 400 for
   `?revision=0`, 500 `revision_not_found` for `GET .../comments?revision=5`, and 405 for `go` with another
   method.

On this branch at `2a2565c`, run on December 21, 2026 at about 9:24 PM MST in the same way, with the portal started
as it runs (`node portal/src/server.ts`), with no factory configured and the development sign-in on. Pantry List
(`pat.po`) and Recipe Box (`rita.po`) were registered, and the Pantry List PRD was submitted, which the local
stand-in mapped as Pantry List's epic map `epic-1`. `pat.po` approved and locked `epic-1`. Each of `rita.po` and
`sam.outsider` then sent 165 requests to Pantry List's map addresses: the map page, a revision page and the draft
map page, and the API addresses for comments, revisions, approval, telling Flo to go and sending comments to
Archie, for `epic-1`, `initiative` and a map that does not exist (`epic-99`), each with GET, POST, PUT, PATCH and
DELETE, including `?revision=0` and `?revision=5` on the comments addresses.

- `rita.po` and `sam.outsider`: all 165 requests answered 404, where on `main` at `474630a` 131 answered 404, 15
  answered 400 `comment_invalid`, 12 answered 405 `method_not_allowed`, 5 answered 500 `revision_not_found` and 2
  answered 409 `map_locked`.
- `rita.po` and `sam.outsider`, `POST /api/products/pantry-list/maps/epic-1/comments` and
  `POST .../epic-1/send-to-archie` on the locked map: 404 `comment_forbidden`, where on `main` both answered 409
  `map_locked`. Their POSTs to approve and tell Flo to go answered 404, as on `main`.
- A request with no sign-in: all 165 answered 401, where on `main` 102 answered 401, 51 answered 404 `not_found`
  (methods and addresses with no map route) and 12 answered 405 `method_not_allowed` (`go` with another method).
- Unchanged for the owning team: `pat.po` posting a comment to, sending comments to Archie for, and approving the
  locked `epic-1` answered 409 `map_locked`. Reading its comments and revisions and its page answered 200, `GET`
  on `go` answered 405, and posting a comment with `?revision=0` answered 400.

The portal tests add 2 cases (`portal/test/product-map-ownership-before-lock.test.ts`), one with the development
sign-in and one with factory sign-in against a local factory fake. Both fail on `main` at `474630a`: `rita.po`'s
POST of a comment to Pantry List's locked `epic-40` answered 409 `map_locked`. Both pass on this branch.

On this branch at `2a2565c`, run one suite after another after `npm ci`, as uid 1000, on December 21, 2026 from
9:19 PM to 9:23 PM MST: the portal suite passed 750 of 750, installer 150 of 150, fleet 73 of 73, Thanos 48 of 48 and
QA 30 of 30, and the portal, installer and QA typechecks passed.

Still as on `main`, for the product's own team only: `GET /api/products/<id>/maps/<epic>/comments?revision=<n>`
for a revision that is not stored answers 500 `revision_not_found` instead of 404.

## The grooming command-line tool leaves out the file path when a grooming record cannot be read because of a file system error

The section above, "A grooming record that cannot be read is answered plainly and is not overwritten", lists as still
open that the grooming command-line tool prints the file path on disk when a grooming record cannot be read because of
a file system error. The portal answers that case 500 `data_folder_unreadable` without the path
("A portal error when the data folder cannot be written or read leaves out the file path").

Checked on December 21, 2026 at about 9:38 PM MST on `main` at `6b0dbb6`, with the grooming command-line tool run as it
runs (`node portal/src/grooming/cli.ts`) as uid 1000, on a data folder made by its `propose --product pantry-list`.

- The grooming record, `grooming/pantry-list.json` in the data folder, cannot be read because of file permissions
  (mode 000). `list --product pantry-list`, `approve --product pantry-list --epic 1` and `breakdown --product
  pantry-list --epic 1` each exited 1 with `EACCES: EACCES: permission denied, open '<data folder>/grooming/pantry-list.json'`.
  `propose <prd> --product pantry-list --team <team>` exited 1 with `prd_invalid: EACCES: permission denied, open
  '<data folder>/grooming/pantry-list.json'`.
- A directory is at the grooming record's path. The same three commands each exited 1 with `EISDIR: EISDIR: illegal
  operation on a directory, read`, and `propose --product pantry-list` exited 1 with `prd_invalid: EISDIR: illegal
  operation on a directory, read`. This message names no path, but it is the operating system's error, with its code
  printed twice for `list`, `approve` and `breakdown`, and under `prd_invalid` for `propose`, not a plain message.
- In every case the record was left as it was.

The intended behavior:

1. When a product's grooming record exists but cannot be read because of a file system error, such as file permissions
   (`EACCES`) or a directory at the record's path (`EISDIR`), the grooming command-line tool's `list`, `approve`,
   `breakdown` and `propose --product` exit 1 with `data_folder_unreadable:` and one plain message: "the grooming
   record for this product in the data folder could not be read, so nothing was changed. The record is left as it is.
   Check that the data folder can be read, then try again." The message names no file path on disk and no operating
   system error code.
2. The code is `data_folder_unreadable`, the same code the portal answers for this case, not `grooming_file_unreadable`:
   the record itself may be fine, and the problem is that the data folder could not be read, which is fixed by changing
   file permissions or what is at the path, not by repairing the record's content.
3. The record is left as it is: nothing is written over it, and no temporary file is left. Nothing is recorded in
   `approvals.json` by a command that fails this way.
4. Unchanged: a grooming record that is not a grooming record for the product still exits 1 with
   `grooming_file_unreadable:` and its own plain message. A product with no grooming record still exits 1 with
   `grooming_not_found`. A valid record is listed, approved, broken down and proposed again as before. The portal's
   answers for a grooming record that cannot be read because of a file system error stay 500 `data_folder_unreadable`.

On this branch at `3c66501`, run on December 21, 2026 at about 9:51 PM MST in the same way, as uid 1000, on a data
folder made by the grooming command-line tool's `propose --product pantry-list`:

- The grooming record cannot be read because of file permissions (mode 000): `list --product pantry-list`, `approve
  --product pantry-list --epic 1`, `breakdown --product pantry-list --epic 1` and `propose <prd> --product pantry-list
  --team <team>` each exited 1 with `data_folder_unreadable: the grooming record for this product in the data folder
  could not be read, so nothing was changed. The record is left as it is. Check that the data folder can be read, then
  try again.`, with no file path and no `EACCES`, where on `main` at `6b0dbb6` they exited 1 with `EACCES: EACCES:
  permission denied, open '<data folder>/grooming/pantry-list.json'` (`propose` with `prd_invalid:`). The record was
  byte for byte as it was.
- A directory is at the grooming record's path: the same four commands each exited 1 with `data_folder_unreadable:`
  and the same plain message, as uid 1000 and as root, where on `main` they exited 1 with `EISDIR: EISDIR: illegal
  operation on a directory, read` (`propose` with `prd_invalid:`). The directory was still there and empty, and no
  temporary file was left in the grooming folder.
- Unchanged: a valid record was listed (exit 0). A record that is not valid JSON still exited 1 with
  `grooming_file_unreadable:` and its own plain message, for `list` and for `propose --product pantry-list`. A product
  with no grooming record still exited 1 with `grooming_not_found`.
- Unchanged in the portal: with a directory at the grooming record's path, `GET /api/products/pantry-list/grooming`,
  propose, the epic approve and the breakdown each answered 500 `data_folder_unreadable` ("a file in the data folder
  could not be read. Check that the data folder can be read, then try again."), the same status, code and message as
  on `main` at `6b0dbb6`.

The portal tests add 4 cases (`portal/test/grooming-cli-record-fs-unreadable.test.ts`): a directory at the record's
path; the record at mode 000, skipped as root; unchanged behavior for a record that is not valid JSON, no record and a
valid record; and a portal data folder with a directory at the record's path, where the portal's answers are checked
too. On `main` at `6b0dbb6`, 3 of the 4 fail as uid 1000, and as root 2 fail and the mode 000 case is skipped. All 4
pass on this branch as uid 1000, and as root 3 pass and the mode 000 case is skipped.

On this branch at `3c66501`, run one suite after another after `npm ci`, as uid 1000, on December 21, 2026 from
9:46 PM to 9:50 PM MST: the portal suite passed 754 of 754, installer 150 of 150, fleet 73 of 73, Thanos 48 of 48 and
QA 30 of 30, and the portal, installer and QA typechecks passed.

Still as on `main`: when the `grooming` folder itself cannot be read because of file permissions, the command-line
tool's `list`, `approve` and `breakdown` exit 1 with `grooming_not_found`, as if no grooming had been proposed, and
`propose --product` exits 1 with `prd_invalid:` and the path of its temporary file. A grooming record that is a
symbolic link to itself is treated as no record. When the `grooming` folder is a file, `propose --product` exits 1
with `prd_invalid: EEXIST` and that folder's path.
