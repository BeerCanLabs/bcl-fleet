# A product's repo, created and opened to the fleet by the person who asks for it

When someone saves a product, they sign in once on GitHub. That is all they do, for a new repo and for one that is there. With
their authorization a new repo is created with its first files and branch rules, and the fleet's six GitHub Apps are added to the
repo. They become its admin, and GitHub decides whether they may. Everything after that is done by each agent's own app, never with
the person's sign-in.

The sign-in goes through the factory's **registration app**, a seventh GitHub App that belongs to no agent
([below](#once-for-the-factory)). No agent app has Administration or an organization permission.

**Status.** The portal side and the factory side are built and tried against each other with a stand-in for GitHub, not on GitHub
itself. Until a fleet admin set the registration app up, a new product has no way to get a repo, and the pages say so. On a factory
that does not offer the sign-in, a person creates the repo on GitHub, adds the apps there, and shows that the repo is theirs with
the one-time code ([guided-setup.md](guided-setup.md)).

## What the person sees

- **New product.** After **Save** the chat leads to `/ui/products/<id>/github`. The page names the repo, who can see it and what
  is done, and offers **Continue to GitHub**. Flo is started when the person is back and her app is on the repo. She does not
  create repos, so someone who may not create them asks someone on the product's team who may.
- **Existing repos.** The same page, linked from the chat and the product page, shows each repo in one line: no agent yet, those
  that are missing, or all six. **Sign in with GitHub** adds the agents that are missing. When the factory says that GitHub calls the
  person an admin of a repo, that repo is connected to the product, with no one-time code. A repo they are no admin of is named, and
  the others go on. One of its admins does that one: anyone on the team adds them on the product page, then they open this page. Flo
  starts once, after the last one. **Use another repo** replaces a repo that was named wrongly.
- **Several repos.** The factory does one repo for each authorization. The portal goes from one to the next by itself; GitHub
  asks the person the first time and sends them straight back after that. When it stops halfway, what is done stays, the
  page names each repo that is left, and signing in again does the rest. After five repos the page stops with **Go on**, because
  a browser gives up after some twenty redirects in a row. A product can have ten repos (`repos.max_per_product`), and one is added
  later on the same page.
- **The same state as JSON** is at `GET /portal-api/products/<id>/github`, for the product's team. The page is drawn from it.
  `POST` to the same address does what the page's buttons do, and answers with the new state: `{"action": "flo"}` starts Flo on a
  repo that is there, `{"action": "add-repo", "repo": "owner/name"}` adds a repo, and `"leave-out"` leaves one out. Only the GitHub
  sign-in needs a person in a browser: it answers 403 `person_only` with the page's link in `url`. A step that can't be done now
  answers with `error` `github_step_refused` and says why.
- **What is left** is read from GitHub, through the factory, each time the page is opened. Where the factory does not show it to a
  member, the page says what the last sign-in did. An app that is on the repo has no link any more. An app that is not installed on
  the organization at all needs an organization owner once.
- **After GitHub** the person lands on the same page, without GitHub's code in its address. For five minutes, and only for the
  session that did it, the page says what came of it: whether the repo was created now or in an earlier try, which GitHub
  account was used, and the result for each app. It says that the person is the repo's admin only when the factory says so.
- **When GitHub or the factory refuses**, the page says why in its own words.
- The company's answer to who may create product repos holds here as well, and only the product's team can use the page.
- The fleet's test product gets its repo the same way. A product saved through `POST /api/products` does not.

## What a new repo gets

The portal sends these with the start of the sign-in, and the factory writes them (`portal/src/setup/repo-files.ts`):

- **Files**, committed as Flo's app: `sdlc.yaml`, the starter workflow `.github/workflows/test.yml` (not for a repo made from a
  template, which brings its own), and the job files of Tessa and Thanos.
- **Rules for the default branch**, the ruleset `fleet-default-branch`: a pull request with one approval that new commits dismiss,
  the check `test`, no force push and no deletion. The repo's admins can get around it.

GitHub's plan may allow no rules on a private repo. The repo is then set up without them, the page says that an agent could merge
its own work, and Flo starts. A repo made from a template gets the same rules. GitHub makes a repo from a template only as private
or public: fleet setup refuses `internal` with a template, and a fleet that saved both before is told to change one.

A repo that was there keeps its own branch rules and files. Flo reads the rules, warns when the default branch is not protected,
and changes none: her app has no Administration.

## The main repo

The first repo the team asked for is the product's main repo. `sdlc.yaml`, the epics and stories, and the test and
deploy jobs of Tessa and Thanos are there. When it cannot be connected yet and another repo is, it stays the main one: Flo does not
start before it is connected or the person leaves it out, and the page says so. Left out, the next one is the main repo. The
agents can work in every repo of the product.

## A repo that is added later

Flo is told of that repo only, also for a product that began as a brand-new one: its own repo and `sdlc.yaml` stay. She looks
at the branch rules of the added repo and changes nothing. The page and the product page name each repo whose default branch is
not protected, or that nobody has looked at. When Flo could not be started, for example because the sign-in stopped halfway or the
factory's answer did not arrive, both pages say which repo she does not know yet, with **Start Flo**. When the factory does not
offer the sign-in any more, the team shows that the repo is theirs with the one-time code
([guided-setup.md](guided-setup.md)).

## What still needs Flo's run

The files and the branch rules of a new repo are there before she starts. Her run checks the repo, adds what is missing on a
branch she may write to, and reports whether the default branch is protected. It is plain code in her tools; no AI decides what is
in the files.

## Who holds what

The registration app is a GitHub App, not an OAuth App: its user token can do no more than both the app and the person may, and
an OAuth App would need the broad `repo` scope. The factory exchanges the code, because it keeps the app's client secret and knows
the agents' installation ids. The factory keeps no private key of the registration app, so nothing can act through it without a
person. The portal and the agents never get the token.

The portal starts the step only from its own page, keeps a hash of the state for ten minutes, takes GitHub's return once and
only from the session that started it, and sends the person only to GitHub's authorize page with that state, the exact return
address and PKCE, and without a scope.

**Before the code is used** the portal looks at everything again, because the person may have been at GitHub for minutes: they are
still on the product's team, the company still lets them create repos, the repo is still the product's and no other
product's, and Flo is not working. If not, the code is thrown away and nothing is done. Choosing another repo or name ends
every authorization that was started for the old one, and what came of the old one is not shown any more. While a code is being
used, nothing wakes Flo for the product, its repo and name stay, and the page says that it is working.

**When the factory's answer does not arrive,** the factory may still be working. The portal then holds the product until five
minutes after the code was sent, says so, and says when to try again. After that the product is free by itself.

**What is kept.** The product's record holds, for each authorization that was used: the repo, the signed-in person, the GitHub
account, the time, whether the repo was created, and the result for each app, or the code of the refusal (`repoSetups`). An
authorization that was not used, for example because the factory was busy, is not in it.

**Who may see what on the factory.** A plain member of a product's team may wake Flo but may read neither the factory's agent list
nor the agents' GitHub Apps. The portal takes the agents' ids from `PORTAL_FLEET_COMPANY`, which the installer sets. Without it, it
goes by what it kept from the last fleet admin who opened fleet setup (`known-fleet.json` in the data folder: the six ids, and GitHub's
page for each app; no key, no permission). The factory checks the ids again. For such a member the page cannot see which apps are on a
repo: it goes by what the last sign-in did.

## Once for the factory

A fleet admin and an organization owner do this once, in fleet setup.

1. **Allow the sign-in in the factory.** Fleet setup shows it as **Product teams set up repos with one GitHub sign-in**. Its button
   adds and approves this system, with the admin's own rights. `name` is the portal's add-on name, and `agents` are the fleet's six:

   ```json
   { "id": "github-sign-in", "name": "GitHub sign-in of a person", "kind": "http", "upstream": "https://github.com",
     "oauth": { "kind": "oauth-user", "authUrl": "https://github.com/login/oauth/authorize",
                "tokenUrl": "https://github.com/login/oauth/access_token",
                "forAddon": { "name": "fleet", "agents": ["acme-flow", "acme-archie", "acme-cody", "acme-rev", "acme-tessa", "acme-thanos"] } } }
   ```
2. **Create the registration app**, in the GitHub Apps step, after the six agents' apps. The factory makes the manifest, the portal
   passes it to GitHub unchanged, and hands GitHub's one-time code back. The factory stores the client id and secret only: nobody
   pastes a secret. It asks for the repository permissions Administration (write), Contents (read) and Metadata (read), and the
   organization permission `installation_repositories` (GitHub App installation repository access, write). When GitHub leaves one out,
   fleet setup says which and links to the app's permissions.
3. **Install it on the organization and choose All repositories**, because it has to reach the repos that products get later.
   An organization owner does this.

The factory cannot look at the app afterwards, since it keeps no key of it. So the portal cannot say whether the app is installed
or was deleted on GitHub. The next sign-in says it (`registration_app_not_installed`). Creating a new one after a deletion goes
through the factory's `replace`.

A fresh fleet setup on a factory that still holds the keys of agent apps that were deleted on GitHub shows them as deleted, and
**Create GitHub App** replaces them.

## What the factory answers

The factory's own description is in its `docs/CREATING_AGENTS.md`, section 6. All three repo-setup routes need the right to wake Flo and accept only a
person signed in through the portal's add-on, because the portal holds the rules on who may ask for which repo.

| Route | Answer |
|---|---|
| `GET /api/v1/keymaster/agents/<flo>/github-app/repo-setup?org=<org>` | `{ "ready": true }`, or `{ "ready": false, "missing": [...] }` with `registration_app` or `org` (the registration app is of another organization). `403` until the system above is approved. |
| `POST .../repo-setup/start` with `{ repo, create?, apps, redirectUri }` | `{ authorizeUrl, state }`. The state works once, for ten minutes, for this person and this request. |
| `POST /api/v1/keymaster/github-app/repo-setup/finish` with `{ code, state }` | What was done for the one repo. |

`create` is `{ visibility, description, template, topics, ruleset?, files?, filesBy? }` and is left out for a repo that is there.
`ruleset` is `{ name, adminBypass, rules }`. `files` are `sdlc.yaml` and `.github/workflows/*.yml`, and `filesBy` is the agent whose app
commits them (Flo).

`finish` creates the repo or finds it, adds each app, sets the topics that mark a new repo as the product's, adds the files and then the
rules, because the rules refuse a commit straight to the default branch. The token is revoked after that. Doing it again is safe: a
repo from an earlier try is taken up again, and a file or a ruleset that is there stays.

```json
{ "repo": "acme/widget-shop", "login": "pat-example", "createdNow": true, "madeEarlier": false, "admin": true,
  "apps": [{ "agentId": "acme-cody", "result": "added" }] }
```

`result` is `added`, `already`, `not-installed` or `refused`. With files and rules the answer also has `files` and `ruleset`
(`added`, `already` or `refused`). A refusal is also `200`, with a `code`:

| Code | When |
|---|---|
| `registration_app_not_installed` | The app is not on the organization, is suspended, or the person sees nothing of it. |
| `registration_app_not_all_repos` | It is not installed on all repositories. |
| `registration_app_permission` | It lacks a permission on the organization. |
| `repo_missing` | A repo that should be there is not, or the person's GitHub account does not see it. |
| `repo_exists` | The name is taken by a repo that is not this product's. The team decides. |
| `not_repo_admin` | The person is no admin of a repo that was there. |
| `may_not_create`, `template_failed` | GitHub did not let the person create it, or not from the template. |
| `repo_not_marked` | The repo is there and its topics are not. Doing the step again finishes it. |
| `files_refused` | A file could not be added: a file there differs, or Flo is not on the repo. The rules are not set yet. |
| `ruleset_needs_plan` | The organization's plan allows no branch rules on this repo. The rest is done. |
| `ruleset_refused` | GitHub refused the rules. |
| `sso_required` | The organization asks for single sign-on. `ssoUrl` is GitHub's page for it. |
| `code_refused`, `github_unavailable` | GitHub did not accept the code, or does not answer. |
| `client_secret_refused` | GitHub does not take the client secret the factory has. Create the registration app again. |

The registration app itself is behind `GET /api/v1/keymaster/github-registration-app` (`{ "configured": false }`, or `configured`,
`slug`, `org` and `installUrl`), `POST .../start` with `{ org, redirectUri, replace? }` and `POST .../conversions` with `{ code, state }`.

With another status nothing was done, the authorization does not count as used, and the body is `{ "error": "<code>" }`: `400 bad_input`, `400 state_invalid`, `401 unauthorized`,
`403 forbidden`, `409 busy`, `503 not_ready`, `503 state_file_damaged` and `503 repo_record_not_written` (the factory could not read or write its own notes, so it began nothing), and only from `start` `503 github_unavailable`. `busy` means that another finish
for the same repo is running. It does not use the state up, so the portal sends the same code and state again, up to six times with three
seconds between. It waits up to 60 seconds for each answer. It says each code in its own words and never shows the factory's text. After
`unauthorized` the person signs in to the portal again and starts the step anew.

## Which apps are on a repo

The portal first asks the factory with the person's own authorization which apps are on that one repo
(`GET /api/v1/keymaster/agents/<Flo's id>/github-app/repo-setup/apps?repo=<owner>/<name>`). The factory answers it for a person who
may start the step, a plain member of a product's team included. Only a clear `true` or `false` counts. When it says nothing, the
portal reads each app's repos with the person's own authorization, or with its own read identity
(`PORTAL_FACTORY_SERVICE_TOKEN_FILE`) where the factory lets that token read this, and only for a member of the product about the
product's own repos. Otherwise the last sign-in counts.

## Not settled on GitHub

From GitHub's published API data (`server-to-server-permissions.json` in `github/docs`, read December 31, 2026), an app's user token
may call `POST /orgs/{org}/repos` (with `administration` write) and `PUT /user/installations/{id}/repositories/{repo}` (for an admin of
the repo, with `installation_repositories` write). Tried on GitHub that day, in a test organization, with a person's token of an app
that had these permissions: the `PUT` added a repo to another app's installation.

Not tried yet, so to be tried on a real organization: that the manifest may ask for `installation_repositories`; that a registration
app on all repositories reaches an existing repo and a new one at once; and that GitHub lets the person's token add the ruleset.

Code: `portal/src/setup/github-repo-setup.ts`, and next to it `registration-app.ts`, `repo-files.ts`, `github-sign-in.ts` and
`known-fleet.ts`, and `repoSetupPage` in `portal/src/ui/intake.ts`. Tests: `portal/test/github-repo-setup.test.ts`,
`github-sign-in.test.ts`, `github-app-create.test.ts` and `repo-files.test.ts`.
