# Guided setup in the Product Portal chat

This page specifies the guided setup and configuration flow that [ga.md](ga.md) asks for
("Guided setup and configuration"). It is written precisely enough to build from: every question the
guide asks, the structured answers it offers, and what each answer saves.

It describes the intended flow. Where the code does not do this yet, [ga.md](ga.md) lists it as a
remaining GA gap.

## Principles

- **One guide.** Flow's robot chat at `/ui/setup` is the only place to set up and configure the fleet and to
  set up a product. Fleet configuration is not a separate admin form outside the chat.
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
| Fleet admin, fleet configuration incomplete | The fleet configuration questions first, then the readiness status, then the choice to set up a product. |
| Fleet admin, fleet configuration complete | The start question: **Set up or change fleet configuration**, **Check fleet readiness**, **Set up a product**. |
| Not a fleet admin | Product setup. Fleet configuration is not offered. If a brand-new product cannot be planned because fleet settings are missing, Flow names the missing settings and says a fleet admin needs to fill them in. |

The old admin settings address `/ui/admin/settings` sends a fleet admin to the guided chat and gives
anyone else the same refusal as before (401 when not signed in, 403 when signed in but not an admin).

## Fleet configuration questions (fleet admin only)

Flow asks these in order. Before each answer is saved, Flow shows a recap and a **Save fleet configuration**
button. Saving writes the fleet admin settings (the same record `/api/admin/settings` reads and writes),
with the same validation and secret refusal.

For every question, when a value is already saved, the first button is **Keep "<saved value>"**.

| # | Question | Structured answers | Saves |
|---|---|---|---|
| F1 | What is the company's name? It shows at the top of every portal page. | Name field "Company name" (at most 80 characters). | `company_name` |
| F2 | Which cloud does the fleet use for new products? | Buttons: **AWS**, **Google Cloud (GCP)**. GA is a factory in AWS or GCP, so no other cloud is offered. | `cloud.target` (`aws`, `gcp`) |
| F3 | Which region should new products use by default? | Buttons with common regions for the chosen cloud: AWS `us-east-1`, `us-east-2`, `us-west-2`, `eu-west-1`, `eu-central-1`; GCP `us-central1`, `us-east1`, `us-west1`, `europe-west1`. Plus a name field "Another region" for a region not listed (lowercase slug). | `cloud.region` |
| F4 | What is the default environment name for new products? | Buttons: **devspace**, **dev**, **test**, **staging**, **prod**. Plus a name field "Another environment name" (lowercase slug). | `cloud.environment` |
| F5 | In which GitHub organization should new products' repos be created? | List of GitHub owners of repos already registered in the portal and the saved organization, if any. Plus a name field "Another organization". | `new_product.github_org` |
| F6 | How should new repos be named? | Buttons showing the rule and an example for a product named "Widget Shop": **Product ID** (`{scope_id}`, example `widget-shop`), **app- prefix** (`app-{scope_id}`, example `app-widget-shop`), **Product name** (`{name}`). | `new_product.repo_name_rule` |
| F7 | How visible should new repos be? | Buttons: **Private**, **Internal**, **Public**. | `new_product.repo_visibility` |
| F8 | Should new repos start from a template? | Buttons: **No template (empty repo)**, plus repos already registered in the portal. Plus a name field "Another template repo (owner/name)". | `new_product.repo_template` (empty for no template) |
| F9 | Which branch is the base branch for new products? | Buttons: **The new repo's default branch**, **main**, **master**. Plus a name field "Another branch name". | `new_product.base_branch` |
| F10 | Which CI checks must pass before a change merges? | Multi-select buttons: **None**, **test**, **build**, **lint**. Confirm with **Use these checks**. | `new_product.required_checks` |
| F11 | Where does a new product's backlog live? | Buttons: **GitHub Projects**, **Jira**. | `new_product.backlog_tool` |
| F12 (GitHub) | How should a new product's board be named? | Buttons with examples: **Product name** (`{name}`), **Product name + " board"** (`{name} board`), **Product ID** (`{scope_id}`). | `new_product.board_title_rule` |
| F13 (GitHub) | Which columns should a new board have? | Buttons: **Default: Backlog, Ready, In progress, In review, Done**, **Default: Backlog, In progress, Done**, and **Keep** the saved columns if any. | `new_product.board_columns` |
| F14 (GitHub) | Should new boards be copied from an existing board? | Buttons: **Don't copy a board**, and **Keep** the saved board if any. Plus a name field "Board to copy (org/projects/number)". | `new_product.board_template_project` |
| F12 (Jira) | How should a new Jira project key be formed? | Buttons with examples: **Product ID in capitals** (`{SCOPE}`, example `WIDGETSHOP`), **Product ID** (`{scope_id}`). | `new_product.jira_project_key_rule` |
| F15 | Does this company use DRAFT (the Deployable Reference Architecture Framework Toolkit)? | Buttons: **Already adopted DRAFT**, **Want to adopt DRAFT**, **No DRAFT**. | `draft.answer` |
| F16 (Already adopted or Want to adopt) | Which repository is the company's drafting table? | List of repos already registered in the portal and the saved drafting table, if any. Plus a name field "Another repository (owner/name)". | `draft.drafting_table` |

After saving, Flow shows the saved values. For **Want to adopt DRAFT**, Flow says the choice is recorded and
that pulling in the DRAFT installation is still done by the command-line DRAFT setup step
(`portal/src/setup/cli.ts`), not by the chat.

## Fleet readiness status (fleet admin only)

After fleet configuration, Flow shows one status line per setup item from [ga.md](ga.md) ("What setup
includes"). Each line says what the portal can actually tell:

| Item | What the status says today |
|---|---|
| Fleet configuration | **Done** when every setting a brand-new product needs is saved; otherwise **Missing:** the names of the missing settings. |
| DRAFT add-on | **Answered:** the saved answer; or **Not answered yet**. |
| Fleet agents running with LLM access (Flow, Archie, Cody, Rev, Tessa, Thanos) | **Not checked yet:** nothing confirms the six agents are running with LLM access. Lists the GitHub Apps the portal has configured, per agent. |
| Chuck Finley available (factory house staff) | **Not checked yet:** nothing checks that Chuck Finley is available. |
| One GitHub App per fleet agent | **Partly configured** or **Not configured:** lists which agents have a configured app. Thanos has no app yet. |
| Thanos cloud credentials and environment | **Not checked yet:** nothing checks Thanos's credentials. Shows the saved cloud target, region and environment as names only. |
| Tessa Playwright and test infrastructure | **Not checked yet:** nothing sets up Tessa's test infrastructure. |

Each unfinished item names the GA gap it belongs to. The step ends with buttons: **Check again**,
**Change fleet configuration**, **Set up a product**.

## Product setup questions

| # | Question | Structured answers | Saves |
|---|---|---|---|
| P1 | Is this an existing project, with code already in GitHub, or a brand-new one? | Buttons: **Existing project**, **Brand-new project**. | product `kind` |
| P2 | What is the product called? | Name field "Product name". Flow then proposes the short ID made from the name (adding a number if taken) and asks **Use "<id>"** to confirm. | product `name`, `productId` |
| P3 | Who is it for? | Buttons: **Our customers**, **Our own staff**, **Our customers and staff**, **Other teams in the company**. Plus **Skip this**. | product `purpose`, as "For our customers." and so on |
| P4 | What kind of product is it? | Buttons: **A website people use**, **A web app with accounts**, **An online store**, **An internal tool**, **An API or service**. Plus **Skip this**. | added to `purpose`, for example "A website people use. For our customers." |
| P5 (existing) | Where does the code live? | List of repos already registered in the portal, each shown once. Plus a name field "Another repository (owner/name)". Flow then checks the repo as today and offers **Check again**, **Change the repo**, **Continue**. | product `repos` |
| P5 (brand-new) | Here is what Flow would create after you save. | Buttons: **Use this plan**, **Use an existing repo instead**. If fleet settings are missing, Flow names them; a fleet admin gets **Set up fleet configuration now**, and everyone gets **Use an existing repo instead**. | planned repo (created by Flow's run after save) |
| P6 | Who is the tech lead? | Buttons only, one per factory identity the portal knows: the signed-in person, everyone who has signed in to the portal, and people already on product teams in the portal. No typed name. If the person is not listed, they sign in to the portal once and then appear in the list. | product `techLead`, as the factory identity |
| P7 | Who is the product manager? | Same as P6. | product `pm`, as the factory identity |
| P8 | Recap. | Buttons: **Save**, and **Change** for each answer. | registers the product and starts Flow's run, as today |

After **Save**, Flow's run for a brand-new product uses the fleet configuration saved in the chat (GitHub
organization, repo naming rule, visibility, template, base branch, required checks, board naming rule,
columns and board to copy). The portal process uses those saved settings unless a deployment supplies its
own defaults. When the saved backlog tool is **Jira**, the plan says so, and also says that Flow creates a
GitHub Projects board for a brand-new product today; creating a Jira project is not built yet.
Flow's run for a brand-new product then stops with a plain failure saying that creating a Jira project is not
built yet, instead of naming a missing setting.

After **Save**, the chat shows Flow's run in time order and never contradicts itself: while the run is going
it shows the progress text, and when the run has finished it shows the result (or the failure). For an existing project the result says that Flow onboarded <product> on <repo>, not that it is still onboarding it.

The signed-in person's GitHub repositories are not listed yet. Sign-in now identifies a real factory
person, but the portal does not keep that person's factory access after sign-in, and it has no GitHub
sign-in of its own. Until then the repository list is the repositories already registered in the portal,
plus the name field.

The factory has a list of its principals (`GET /api/v1/principals`), but only a factory admin with
`grants.manage` can read it, so the portal does not use it for the team member picks. The portal instead
records the factory identity of each person who signs in (the identity only, no token).

## Fleet admin check

The portal decides who is a fleet admin with its `isAdmin` check. The portal process still sets that check
to a stub that treats every signed-in person as a fleet admin, so on a portal started that way every
signed-in person can see and change fleet configuration in the chat. The routes themselves refuse unsigned
requests (401) and refuse a signed-in person the check rejects (403). A real fleet admin list is not part
of this slice.
