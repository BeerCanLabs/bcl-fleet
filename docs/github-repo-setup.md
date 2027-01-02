# A product's repo, created and opened to the fleet by the person who asks for it

When someone saves a product, they authorize once on GitHub. With their authorization the repo is created, and the fleet's
six GitHub Apps are added to that one repo. They become its admin, and GitHub decides whether they may. Flo then makes the
board, `sdlc.yaml` and the branch rules as before. For repos that are there already, the apps are added and the repos are
connected to the product. Everything after that is done by each agent's own app, never with the person's sign-in.

**Status.** The portal side and the factory side are built and tried against each other with a stand-in for GitHub. The step is
off until a fleet admin set it up once ([below](#once-for-the-factory)). Until then, and on an older factory, Flo creates the
repo as before, and the same page shows one link for each app that is not on the repo.

## What the person sees

- **New product.** After **Save** the chat leads to `/ui/products/<id>/github`. The page names the repo, who can see it and
  the apps, and offers **Continue to GitHub** and **Let Flo create it** for someone who may not create repos. Flo is started
  when the person is back and her app is on the repo.
- **Existing repos.** The same page, linked from the chat and the product page, shows each repo in one line: no agent yet, those
  that are missing, or all six. The page shows one step at a time
  ([below](#whether-flo-is-on-the-repo)). First the person adds Flo's app to the repos by hand. Then **Sign in with GitHub**
  adds the other apps. When the factory says that GitHub calls the person an admin of a repo, that repo is connected to the product, with
  no one-time code. A repo they are no admin of is named, and the others go on. One of its admins does
  that one: anyone on the team adds them on the product page, then they open this page. Flo starts once, after the last one.
- **Several repos.** The factory does one repo for each authorization. The portal goes from one to the next by itself; GitHub
  asks the person the first time and sends them straight back after that. When it stops halfway, what is done stays, the
  page names each repo that is left, and signing in again does the rest. After five repos the page stops with **Go on**, because
  a browser gives up after some twenty redirects in a row. A product can have ten repos (`repos.max_per_product`), and one is added later on the same page.
- **The same state as JSON** is at `GET /portal-api/products/<id>/github`, for the product's team. The page is drawn from it.
  `POST` to the same address does what the page's buttons do, and answers with the new state: `{"action": "flo"}` starts Flo,
  `{"action": "add-repo", "repo": "owner/name"}` adds a repo, and `"leave-out"` leaves one out. Only the GitHub sign-in needs a
  person in a browser: it answers 403 `person_only` with the page's link in `url`. A step that can't be done now answers with
  `error` `github_step_refused` and says why.
- **What is left** is read from GitHub, through the factory, each time the page is opened. Where the factory does not show it to a member, the page says what the last sign-in did. An app that is on the repo has no
  link any more. An app that is not installed on the organization at all needs an organization owner once.
- **After GitHub** the person lands on the same page, without GitHub's code in its address. For five minutes, and only for the
  session that did it, the page says what came of it: whether the repo was created now or in an earlier try, which GitHub
  account was used, and the result for each app. It says that the person is the repo's admin only when the factory says so.
- **When GitHub refuses**, the page says why: the person may not create repos, is no admin of the repo, or has to pass the
  organization's single sign-on. When the organization turned off adding repos for repo admins, an owner does it.
- The company's answer to who may create product repos holds here as well, and only the product's team can use the page.
- The fleet's test product, and products saved through `POST /api/products`, still have their repo created by Flo.

## The main repo

The first repo the team asked for is the product's main repo. `sdlc.yaml`, the board, the epics and stories, and the test and
deploy jobs of Tessa and Thanos are there. When it cannot be connected yet and another repo is, it stays the main one: Flo does not
start before it is connected or the person leaves it out, and the page says so. Left out, the next one is the main repo. The
agents can work in every repo of the product. A repo that was there keeps its own branch rules.

## A repo that is added later

Flo is told of that repo only, also for a product that began as a brand-new one: its own repo, board and `sdlc.yaml` stay. She looks
at the branch rules of the added repo and changes nothing. The page and the product page name each repo whose default branch is
not protected, or that nobody has looked at. When Flo could not be started, for example because the sign-in stopped halfway or the
factory's answer did not arrive, both pages say which repo she does not know yet, with **Start Flo**. When the factory does not
offer the sign-in any more, the team shows that the repo is theirs with the one-time code
([guided-setup.md](guided-setup.md)).

## What still needs Flo's run

The board, `sdlc.yaml`, the test and deploy job files and the branch rules are plain code in Flo's tools; no AI decides what is in
them. They still run inside Flo's run, because the factory gives the key of her app only to a run of hers, and the person's
sign-in is used for nothing but the repo and the apps. To run them without an agent, the factory would have to do them itself
in `finish`, with Flo's installation token, in this order: board, `sdlc.yaml`, job files, branch rules.

## Who holds what

Flo's GitHub App is used, not a separate OAuth App: its user token can do no more than both the app and the person may, and
an OAuth App would need the broad `repo` scope. The factory exchanges the code, because it keeps the apps' keys and knows
their installation ids. The portal and the agents never get the token.

The portal starts the step only from its own page, keeps a hash of the state for ten minutes, takes GitHub's return once and
only from the session that started it, and sends the person only to GitHub's authorize page with that state, the exact return
address and PKCE, and without a scope.

**Before the code is used** the portal looks at everything again, because the person may have been at GitHub for minutes: they are
still on the product's team, the company still lets them create repos, the repo is still the product's and no other
product's, and Flo is not working. If not, the code is thrown away and nothing is done. Choosing another repo or name ends
every authorization that was started for the old one, and what came of the old one is not shown any more. While a code is being
used, nothing wakes Flo for the product, its repo and name stay, and the page says that it is working. The fleet's test product
always gets its repo from Flo.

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

## Whether Flo is on the repo

The portal first asks the factory with the person's own authorization which apps are on that one repo
(`GET /api/v1/keymaster/agents/<Flo's id>/github-app/repo-setup/apps?repo=<owner>/<name>`). The factory answers it for a person who
may start the step, a plain member of a product's team included. Only a clear `true` or `false` counts: an empty answer, a
refusal, a failure or `installed: null` says nothing, and never that Flo is there.

A factory that is older has no such call (404). Then, and whenever it says nothing, the portal reads each app's repos with the
person's own authorization. The factory asks for `credentials.agent.read` there, which a plain member of a product's team does
not have. Then the portal asks with its own read
identity (`PORTAL_FACTORY_SERVICE_TOKEN_FILE`), if it has one and the factory lets that token read this. It does so only for a
member of the product and only about the product's own repos; no other repo's name leaves that answer. No permission is added
for this. The token that [install-path.md](it/install-path.md) describes may do `runs.read` and `ledger.read` only, and a portal on
the factory has no token, so in both the factory does not show it. Then the last sign-in counts: when it was refused with
`repo_missing`, Flo is not on that repo.

The page shows Flo's step for the repos that wait for her, and above it the sign-in for those that are ready:

| What the portal knows | The page |
|---|---|
| Flo is not on the organization | That an organization owner installs her first, with the link. It looks until she is there. |
| Flo is not on the repo | A button to her install page, what to choose there, and what to send an organization owner when GitHub shows "Request". It asks whether the repo's name is right, because GitHub cannot tell a wrong name from a repo she is not on. It looks every 5 seconds (`GET /portal-api/products/<id>/github?check=flo&repo=<repo>`, for the team, changes nothing) and offers **I have added Flo, go on**. |
| Flo is on it | **Sign in with GitHub**. |
| It can't be seen | The same step without the looking. |

A repo where the factory showed Flo stays so when a later answer fails. After an hour of looking the page offers **Check again**.
The link to a GitHub App uses the name the factory reads from GitHub now, so it still works after a rename. Under it the page
gives the organization's installations page, for someone who may not manage the app.

After `repo_missing` the page is at the first step again and says "Flo is not on <repo> yet, so nothing was done."
The JSON has the same in `addFlo` (`unsure`, `refused`), and the `connect-github` step in `click` and `link`.

## Once for the factory

A fleet admin does this once. Fleet setup shows it as **Product teams set up repos with one GitHub sign-in**, with the exact values
of this fleet, and says what is still missing.

1. **Allow it in the factory.** The button in fleet setup adds and approves this system, with the admin's own rights. `name` is the
   portal's add-on name, and `agents` are the fleet's six:

   ```json
   { "id": "github-sign-in", "name": "GitHub sign-in of a person", "kind": "http", "upstream": "https://github.com",
     "oauth": { "kind": "oauth-user", "authUrl": "https://github.com/login/oauth/authorize",
                "tokenUrl": "https://github.com/login/oauth/access_token",
                "forAddon": { "name": "fleet", "agents": ["acme-flow", "acme-archie", "acme-cody", "acme-rev", "acme-tessa", "acme-thanos"] } } }
   ```
2. **Client secret.** In the settings of Flo's app on GitHub, generate a client secret. The app needs the callback URL
   `<portal's public address>/ui/setup/github-repo/callback`. An app created in fleet setup of fleet version 0.48.0 or later has it;
   add it to an older one. In the factory's console, under **Systems**,
   choose **Set client** on this system and paste the client ID and the secret. The secret never goes through the portal.
3. **Permissions of Flo's app.** Administration: read and write, Contents: read or more (Flo has read and write from the start), and the organization permission `installation_repositories`
   (GitHub App installation repository access): read and write. An organization owner accepts them. The other five apps need neither.

The portal cannot check the callback URL. When it is missing, GitHub says so after **Continue to GitHub**.

## What the factory answers

The factory's own description is in its `docs/CREATING_AGENTS.md`, section 6. All three routes need the right to wake Flo and accept only a
person signed in through the portal's add-on, because the portal holds the rules on who may ask for which repo.

| Route | Answer |
|---|---|
| `GET /api/v1/keymaster/agents/<flo>/github-app/repo-setup?org=<org>` | `{ "ready": true }`, or `{ "ready": false, "missing": [...] }` with `client_secret`, `org` or `permission`. `403` until the system above is approved. |
| `POST .../repo-setup/start` with `{ repo, create?, apps, redirectUri }` | `{ authorizeUrl, state }`. The state works once, for ten minutes, for this person and this request. |
| `POST /api/v1/keymaster/github-app/repo-setup/finish` with `{ code, state }` | What was done for the one repo. |

`create` is `{ visibility, description, template, topics }` and is left out for a repo that is there. GitHub makes a repo from a template
only as private or public. Fleet setup says so and lets the admin choose one of the two; for a fleet that saved both before, the sign-in is
not offered and Flo creates the repo.

`finish` creates the repo or finds it, adds each app, and then sets the topics that mark a new repo as the product's. The apps come
first, because the person's token reaches the repo only through Flo's app. The token is revoked after that. Doing it again is safe: a
repo from an earlier try is taken up again.

```json
{ "repo": "acme/widget-shop", "login": "pat-example", "createdNow": true, "madeEarlier": false, "admin": true,
  "apps": [{ "agentId": "acme-cody", "result": "added" }] }
```

`result` is `added`, `already`, `not-installed` or `refused`. A refusal is also `200`, with a `code` and always `"apps": []`:

| Code | When, and what the portal does |
|---|---|
| `repo_missing` | A repo that should be there is not, or Flo's app is not on it. The portal shows Flo's link first. |
| `repo_exists` | The name is taken by a repo that is not this product's. The team decides. |
| `not_repo_admin` | The person is no admin of a repo that was there. |
| `may_not_create`, `template_failed` | GitHub did not let the person create it, or not from the template. |
| `repo_not_marked` | The repo is there and its topics are not. Apps may have been added all the same. Doing the step again finishes it. |
| `sso_required` | The organization asks for single sign-on. `ssoUrl` is GitHub's page for it. |
| `code_refused`, `github_unavailable` | GitHub did not accept the code, or does not answer. |
| `client_secret_refused` | GitHub does not take the client secret the factory has. Do step 2 of the one-time setup again. |

With another status nothing was done, the authorization does not count as used, and the body is `{ "error": "<code>" }`: `400 bad_input`, `400 state_invalid`, `401 unauthorized`,
`403 forbidden`, `409 busy`, `503 not_ready`, `503 state_file_damaged` and `503 repo_record_not_written` (the factory could not read or write its own notes, so it began nothing), and only from `start` `503 github_unavailable`. `busy` means that another finish
for the same repo is running. It does not use the state up, so the portal sends the same code and state again, up to six times with three
seconds between. It waits up to 60 seconds for each answer. It says each code in its own words and never shows the factory's text. After
`unauthorized` the person signs in to the portal again and starts the step anew.

## What GitHub's documents settle, and what they do not

From GitHub's published API data (`server-to-server-permissions.json` in `github/docs`, read December 31, 2026):

| Call | An app's user token | Permission of the app |
|---|---|---|
| `POST /orgs/{org}/repos`, `POST /repos/{template}/generate` | works | `administration` or `repository_creation` (write) |
| `PUT /user/installations/{id}/repositories/{repo}` | works, for an admin of the repo | `installation_repositories` (write) |

**Tried on GitHub on December 31, 2026**, in a test organization, with a token that a person gave Flo's app and with the permissions above:

1. Flo's app, with the person's token, adds a repo to **another** app's installation: `PUT` answered `204`, and the repo was on the other app's list.
2. A repo that the person created with Flo's app was in Flo's installation at once. Flo's app was on all repositories there.

**Not settled**, so to be tried before a fleet admin whose apps are on selected repositories turns this on:

1. Is a new repo in Flo's installation at once when her app is on selected repositories?
2. Can an existing repo that Flo's app is not on yet be added at all? A user token reaches only repos that the app is on, so the
   factory answers `repo_missing`, and a person adds Flo by hand.
3. Can a manifest ask for `installation_repositories`? GitHub's description of app permissions does not list it.

The same data says that `PUT` also takes an app's **installation** token. If that is so, Flo could add the apps without a person.

**The test.** In a test organization with two of the fleet's apps on selected repos: give Flo's app the permission, accept it, and
turn on device flow for the app while testing.

```bash
curl -s -X POST https://github.com/login/device/code -H 'accept: application/json' -d client_id=$FLO_CLIENT_ID
```

Enter the code at `github.com/login/device`, then take the token:

```bash
curl -s -X POST https://github.com/login/oauth/access_token -H 'accept: application/json' -d client_id=$FLO_CLIENT_ID -d device_code=$DEVICE_CODE -d grant_type=urn:ietf:params:oauth:grant-type:device_code
```

Create a repo as the person, and note its `id`:

```bash
curl -s -X POST https://api.github.com/orgs/$ORG/repos -H "authorization: Bearer $USER_TOKEN" -d '{"name":"fleet-access-test","private":true,"auto_init":true}'
```

Add it to Cody's app. `$CODY_INSTALLATION` is the number at the end of the app's settings page in the organization:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X PUT https://api.github.com/user/installations/$CODY_INSTALLATION/repositories/$REPO_ID -H "authorization: Bearer $USER_TOKEN"
```

For what is not settled, put Flo's app on selected repositories first. Then look for the new repo with Flo's token for question 1, repeat
the `PUT` with Flo's own installation and a repo that her app is not on for question 2, and with Flo's installation token for the last point.
When question 2 is answered with `403` or `404`, a person still adds an existing repo to Flo's app once, and the rest follows from there.

Code: `portal/src/setup/github-repo-setup.ts`, `github-sign-in.ts` and `known-fleet.ts` next to it, and `repoSetupPage` in `portal/src/ui/intake.ts`. Tests:
`portal/test/github-repo-setup.test.ts` and `portal/test/github-sign-in.test.ts`.
