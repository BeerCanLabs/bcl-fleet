# A product's repo, created and opened to the fleet by the person who asks for it

When someone saves a product, they authorize once on GitHub. With their authorization the repo is created, and the fleet's
six GitHub Apps are added to that one repo. They become its admin, and GitHub decides whether they may. Flo then makes the
board, `sdlc.yaml` and the branch rules as before. For repos that are there already, the apps are added and the repos are
connected to the product. Everything after that is done by each agent's own app, never with the person's sign-in.

**Status.** The portal side is built. It stays off until the factory offers the routes below, which no factory does yet. Until
then Flo creates the repo as before, and the same page shows one link for each app that is not on the repo.

## What the person sees

- **New product.** After **Save** the chat leads to `/ui/products/<id>/github`. The page names the repo, who can see it and
  the apps, and offers **Continue to GitHub** and **Let Flo create it** for someone who may not create repos. Flo is started
  when the person is back and her app is on the repo.
- **Existing repos.** The same page, linked from the chat and the product page, shows each repo in one line: no agent yet, those
  that are missing, or all six. First the person adds Flo's app to the repos by hand: the page has one link
  for each organization and says what to click. Then **Sign in with GitHub** adds the
  other apps. When the factory says that GitHub calls the person an admin of a repo, that repo is connected to the product, with
  no one-time code. A repo they are no admin of is named, and the others go on. One of its admins does
  that one: the product owner adds them to the team on the product page, then they open this page. Flo starts once, after the last one.
- **Several repos.** The factory does one repo for each authorization. The portal goes from one to the next by itself; GitHub
  asks the person the first time and sends them straight back after that. When it stops halfway, what is done stays, the
  page names each repo that is left, and signing in again does the rest. After five repos the page stops with **Go on**, because
  a browser gives up after some twenty redirects in a row. A product can have ten repos (`repos.max_per_product`), and one is added later on the same page.
- **The same state as JSON** is at `GET /portal-api/products/<id>/github`, for the product's team. The page is drawn from it.
- **What is left** is read from GitHub, through the factory, each time the page is opened. An app that is on the repo has no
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

## What the factory has to offer

All three routes need the privilege to wake Flo, are answered with `Cache-Control: no-store`, and name agents by id.

**Only through the portal.** The routes accept a person's token only when it was issued to the portal add-on's own client. The
portal's rules (the product's team, who may create repos, the name and the mark) are not known to the factory, so any other
client would go around them. A factory that lets another client in has to enforce the same rules itself.

**1. `GET /api/v1/keymaster/agents/<flo>/github-app/repo-setup?org=<org>`**

`200 { "ready": true }` when Flo's app serves the organization, its client id and secret are stored, and the app has the
permissions below. Otherwise `200 { "ready": false, "missing": [...] }` with any of `client_secret`, `permission`, `org`.
Any other answer counts as no.

**2. `POST /api/v1/keymaster/agents/<flo>/github-app/repo-setup/start`**

```json
{ "repo": "acme/widget-shop",
  "create": { "visibility": "private", "description": "...", "template": null, "topics": ["fleet-created", "fleet-made-<mark>"] },
  "apps": ["acme-flow", "acme-archie", "acme-cody", "acme-rev", "acme-tessa", "acme-thanos"],
  "redirectUri": "https://factory.example/fleet/ui/setup/github-repo/callback" }
```

`create` is left out for a repo that is there. Answer: `200 { "authorizeUrl", "state" }`. `authorizeUrl` is GitHub's
`/login/oauth/authorize` with exactly `client_id`, `redirect_uri`, `state`, `code_challenge` and `code_challenge_method=S256`.
The factory accepts only the portal add-on's own `redirectUri`, only the fleet's six agents in `apps` (Flo, Archie, Cody, Rev,
Tessa and Thanos, as this portal's fleet has them; any other agent of the registry is refused), and only an organization that
Flo's app serves. The state is signed, works once, ends after ten minutes, and binds the person and the whole request, so
nothing in it can change later. The PKCE verifier stays in the factory.

**3. `POST /api/v1/keymaster/github-app/repo-setup/finish`** with `{ "code", "state" }`, from the same person.

**One at a time for each repo.** While a finish for a repo runs, another one for the same repo is answered `409 busy`, whoever
sends it. That does not use up its state. The portal waits up to 60 seconds for the answer. The factory finishes the work even
when the portal has stopped waiting, or a later try goes on where it stopped.

1. **Exchange the code** with the client secret and the verifier. Treat the token and any refresh token as secrets from the first
   moment: never logged, never stored, never in an answer. Read the person's login from `GET /user`.
2. **Find the repo,** with the person's token and also with the installation token of the setup agent (Flo) where there is one,
   because each may see a repo that the other does not.
   - **It is not there, and `create` is asked.** First **store the intent durably**: the request, the person, owner and name, the
     `fleet-made-` mark, and the time, taken from the `Date` header of GitHub's answer. Then `POST /orgs/{org}/repos` with
     `auto_init`, or `POST /repos/{template}/generate`. Store the new repo's id with the intent as soon as GitHub gives it. When
     GitHub says that the name already exists, answer `repo_exists`.
   - **It is not there, and `create` is not asked:** `repo_missing`.
   - **It is there, and `create` is asked.** It is this product's when it has the same mark, or when its **id** is the one stored
     for this owner, name and mark. When an intent is stored without an id, the answer to the create call was lost. Then the
     **same person** may adopt a repo without any mark, only if it was created after the intent was stored, the person is its
     admin, it has no commits beyond the one GitHub makes or those of the template, and the factory
     has no other intent, id or mark for it (it does not know the portal's products). In every other case change nothing and answer `repo_exists`.
   - **It is there, and `create` is not asked:** go on with it.
3. **Check the admin.** For every repo that was there before this call, with `create` or without, the person must have
   `permissions.admin`, else `not_repo_admin`.
4. **Set the topics,** only with `create` and when they are not there yet. When it fails: `repo_not_marked`, and a later try
   finishes it.
5. **Add the apps.** For each: find its installation on the organization with the app's own key. When the repo is not in it,
   `PUT /user/installations/{installation_id}/repositories/{repository_id}` with the person's token. Touch no other repo, no other
   app, and never the choice between all and selected repos. One refusal does not stop the others.
6. **Always,** also after a failure: `DELETE /applications/{client_id}/token`, and forget the token.

The answer once the code was sent to GitHub is **`200`**, also for a refusal, which adds `code`:

```json
{ "repo": "acme/widget-shop", "login": "pat-example", "createdNow": true, "madeEarlier": false, "admin": true,
  "apps": [{ "agentId": "acme-cody", "result": "added" }] }
```

```json
{ "repo": "acme/widget-shop", "login": "pat-example", "createdNow": false, "madeEarlier": false, "admin": false,
  "apps": [], "code": "not_repo_admin" }
```

`login` is the GitHub account the token belongs to, and is left out only when it is not known. `createdNow` is true only when
this call created the repo, `madeEarlier` only when an earlier try for the same product did; both are false for any other repo.
`admin` is true only when GitHub said `permissions.admin` for the person on this repo. `result` is `added`, `already`,
`not-installed` or `refused`. An answer with a `code` is never a success. Doing all of it again is safe.

**Statuses and codes.** With any status but `200` nothing was done, and the body is `{ "error": "<code>" }`. `start` uses the same
ones, without `busy` and `state_invalid`.

| Status | Code | When |
|---|---|---|
| 200 | none | Done. The result for each app is in `apps`. |
| 200 | `code_refused` | GitHub did not accept the code. |
| 200 | `sso_required` | The organization asks for single sign-on. `ssoUrl` is from GitHub's `X-GitHub-SSO` header. |
| 200 | `may_not_create` | The person may not create repos in the organization. |
| 200 | `repo_exists` | The name is taken by a repo that is not this product's. |
| 200 | `repo_missing` | `create` was not asked, and there is no such repo. |
| 200 | `template_failed` | The repo could not be made from the template. |
| 200 | `not_repo_admin` | The person is no admin of a repo that was there. |
| 200 | `repo_not_marked` | The repo is there, and its topics could not be set. |
| 200 | `app_lacks_permission` | Flo's app misses a permission. |
| 200 | `github_unavailable` | GitHub is out of order or limits the rate. Trying again is safe. |
| 400 | `bad_input` | A malformed request, another `redirectUri`, or an agent that is not one of the six. |
| 400 | `state_invalid` | The state is unknown, used, expired or another person's. The answer never says which. |
| 403 | `forbidden` | The caller lacks the privilege, or came through another client. |
| 409 | `busy` | Another finish for this repo is running. The state is not used up. |
| 503 | `not_ready` | The factory cannot do this now, for the reasons that route 1 gives. |

The portal goes by the code, says each one in its own words, and never shows the factory's text. It also takes a refusal with
its code in `error` and another status. After `busy` it does not send the code again: the person starts again.

**Once for each organization,** on Flo's app only:

- **Client secret.** GitHub gives it when an app is created from a manifest, and the factory does not keep it today. For an app
  that exists, the person who manages it makes a new one on GitHub, and it is stored in the factory like the app's other keys.
- **Callback URL.** The `redirectUri` above, on the app. New apps get it from the manifest (`callback_urls`).
- **Permission.** `installation_repositories` (write), which GitHub shows as "GitHub App installation repository access".
  An organization owner accepts it once. Creating the repo uses Administration (write), which Flo's app has already.

## What GitHub's documents settle, and what they do not

From GitHub's published API data (`server-to-server-permissions.json` in `github/docs`, read December 31, 2026):

| Call | An app's user token | Permission of the app |
|---|---|---|
| `POST /orgs/{org}/repos`, `POST /repos/{template}/generate` | works | `administration` or `repository_creation` (write) |
| `PUT /user/installations/{id}/repositories/{repo}` | works, for an admin of the repo | `installation_repositories` (write) |

**Tried on GitHub on December 31, 2026**, in a test organization, with a token that a person gave Flo's app and with the permissions above:

1. Flo's app, with the person's token, adds a repo to **another** app's installation: `PUT` answered `204`, and the repo was on the other app's list.
2. A repo that the person created with Flo's app was in Flo's installation at once. Flo's app was on all repositories there.

**Not settled**, so to be tried before a factory whose apps are on selected repositories answers `ready`:

1. Is a new repo in Flo's installation at once when her app is on selected repositories?
2. Can an existing repo that Flo's app is not on yet be added at all? A user token reaches only repos that the app is on.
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

Code: `portal/src/setup/github-repo-setup.ts` and `repoSetupPage` in `portal/src/ui/intake.ts`. Tests:
`portal/test/github-repo-setup.test.ts`.
