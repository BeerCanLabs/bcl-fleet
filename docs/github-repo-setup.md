# A product's repo, created and opened to the fleet by the person who asks for it

When someone saves a product, they authorize once on GitHub. With their authorization the repo is created, and the fleet's
six GitHub Apps are added to that one repo. They become its admin, and GitHub decides whether they may. Flo then makes the
board, `sdlc.yaml` and the branch rules as before. For a repo that is there already, only the apps are added.

**Status.** The portal side is built. It stays off until the factory offers the routes below, which no factory does yet. Until
then Flo creates the repo as before, and the same page shows one link for each app that is not on the repo.

## What the person sees

- **New product.** After **Save** the chat leads to `/ui/products/<id>/github`. The page names the repo, who can see it and
  the apps, and offers **Continue to GitHub** and **Let Flo create it** for someone who may not create repos. Flo is started
  when the person is back and her app is on the repo.
- **Existing repo.** The same page, linked from the chat and the product page, shows for each app whether it is on the repo,
  and offers **Add with GitHub**. It does not register the repo: that still takes the one-time code
  ([guided-setup.md](guided-setup.md)).
- **What is left** is read from GitHub, through the factory, each time the page is opened. An app that is on the repo has no
  link any more. An app that is not installed on the organization at all needs an organization owner once.
- **After GitHub** the person lands on the same page, without GitHub's code in its address. For five minutes, and only for the
  session that did it, the page says what came of it: whether the repo was created now or in an earlier try, which GitHub
  account was used, and the result for each app. It says that the person is the repo's admin only when the factory says so.
- **When GitHub refuses**, the page says why: the person may not create repos, is no admin of the repo, or has to pass the
  organization's single sign-on. When the organization turned off adding repos for repo admins, an owner does it.
- The company's answer to who may create product repos holds here as well, and only the product's team can use the page.
- The fleet's test product, and products saved through `POST /api/products`, still have their repo created by Flo.

## Who holds what

Flo's GitHub App is used, not a separate OAuth App: its user token can do no more than both the app and the person may, and
an OAuth App would need the broad `repo` scope. The factory exchanges the code, because it keeps the apps' keys and knows
their installation ids. The portal and the agents never get the token.

The portal starts the step only from its own page, keeps a hash of the state for ten minutes, takes GitHub's return once and
only from the session that started it, and sends the person only to GitHub's authorize page with that state, the exact return
address and PKCE, and without a scope.

**Before the code is used** the portal looks at everything again, because the person may have been at GitHub for minutes: they are
still on the product's team, the company still lets them create repos, the repo is still the product's planned one and no other
product's, and Flo is not working. If not, the code is thrown away and nothing is done. Choosing another repo or name ends
every authorization that was started for the old one. While a code is being used, Flo is not started and the name stays.

**What is kept.** The product's record holds, for each authorization that was used: the repo, the signed-in person, the GitHub
account, the time, whether the repo was created, and the result for each app (`repoSetups`).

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

**One at a time for each repo.** While a finish for a repo runs, another one for the same repo waits or is answered `busy`,
whoever sends it. The portal waits up to 60 seconds for the answer. The factory finishes the work even when the portal has
stopped waiting, or a later try goes on where it stopped.

1. Exchange the code with the client secret and the verifier. Treat the token and any refresh token as secrets from the first
   moment: never logged, never stored, never in an answer.
2. With `create`: look for the repo. When it is not there, `POST /orgs/{org}/repos` with `auto_init` (or
   `POST /repos/{template}/generate`). **Store the new repo's id durably with its name and the `fleet-made-` topic at once**,
   before anything else, then set the topics. If that fails, answer `repo_not_marked`. When the repo is there, an earlier try
   made it if it has the same `fleet-made-` topic, or if its **id** is the one stored for this name and topic. In the second
   case set the topics now. In any other case change nothing and answer `repo_exists`. The id counts, not the name: a repo that
   was deleted and made again by someone else is not this one. Nothing is stored about a repo the factory did not create.
3. For **every** repo that was there before this call, with `create` or without: the person must have `permissions.admin` on it,
   else `not_repo_admin`. This is checked before any topic is set and any app is added.
4. For each app: find its installation on the organization with the app's own key. When the repo is not in it,
   `PUT /user/installations/{installation_id}/repositories/{repository_id}` with the person's token. Touch no other repo, no other app,
   and never the choice between all and selected repos. One refusal does not stop the others.
5. Always, also after a failure: `DELETE /applications/{client_id}/token`, and forget the token.

Answer:

```json
{ "repo": "acme/widget-shop", "login": "pat-example", "createdNow": true, "madeEarlier": false, "admin": true,
  "apps": [{ "agentId": "acme-cody", "result": "added" }] }
```

`login` is the GitHub account the token belongs to, from `GET /user`. `createdNow` is true only when this call created the repo,
`madeEarlier` only when an earlier try for the same product did; both are false for any other repo. `admin` is true only when
GitHub said `permissions.admin` for the person on this repo. `result` is `added`, `already`, `not-installed` or `refused`.
Errors are `{ "error" }` with `may_not_create`, `not_repo_admin`, `sso_required` (with `ssoUrl` from GitHub's `X-GitHub-SSO`
header), `repo_exists`, `repo_not_marked`, `app_lacks_permission`, `busy` or `code_refused`. Doing all of it again is safe.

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

**Not settled**, so to be tried on a real organization before a factory answers `ready`:

1. May Flo's app, with the person's token, add a repo to **another** app's installation? The call does not say that it is limited to
   the app's own, but `GET /user/installations` lists only the app's own.
2. Is a repo that the person created with Flo's app in Flo's installation at once? A user token reaches only repos that the app is on.
3. For the same reason: can an existing repo that Flo's app is not on yet be added at all?
4. Can a manifest ask for `installation_repositories`? GitHub's description of app permissions does not list it.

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

`204`, and then the repo in `GET /installation/repositories` with Cody's own token, settles question 1. Look for it with Flo's token
for question 2, repeat the `PUT` with a repo that Flo's app is not on for question 3, and with Flo's installation token for
the last point. If question 1 is answered with `403` or `404`, one authorization covers creating the repo and Flo's own app, and the
links stay for the other five.

Code: `portal/src/setup/github-repo-setup.ts` and `repoSetupPage` in `portal/src/ui/intake.ts`. Tests:
`portal/test/github-repo-setup.test.ts`.
