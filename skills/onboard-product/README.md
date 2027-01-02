# onboard-product

Flo's skill for onboarding a brand-new product on a factory ([docs/guided-setup.md](../../docs/guided-setup.md),
"A brand-new product on a factory"). When the Product Portal saves a brand-new product, it wakes Flo with an
`onboarding` object that holds everything Flo needs: the organization, repo name, visibility, template, board title,
board columns, board template, base branch and the exact `sdlc.yaml` text. Flo does not invent any of these.

Flo calls the tools in this order:

1. `create_product_repo` `{org, name, visibility, description, template?, base_branch?, mark, ownership?}`: `POST /orgs/{org}/repos`
   (with `auto_init: true`, so the default branch exists), or `POST /repos/{template}/generate` when a template repo
   is set. A repo of that name that Flo did not make for this product stops onboarding (`repo_exists`) unless `ownership`
   proves that it is the team's (`existed: true`). A repo more people can see than were asked for, such as a public one when private was asked,
   is refused (`repo_visibility_mismatch`). When the repo's default branch is not `base_branch`, it answers `base_branch_mismatch` plainly.
2. `create_linked_board` `{org, repo, title, columns[], template_project?, mark, ownership?}`: reuses a board with that title only when
   it is already linked to the repo (`existed: true`). Otherwise it creates one already linked to the repo (or copies
   the template board and links it). Before copying, it looks for a copy an earlier try left unlinked: an open board of
   the organization with that title, no linked repo and no item. Otherwise a board elsewhere in the org with the same
   title is never touched. It sets the
   Status options to the columns; options that stay keep their ids.
3. `commit_sdlc_yaml` `{repo, branch, content, message, board, mark, ownership?, protect_existing?}`: writes `sdlc.yaml` with
   `PUT /repos/{repo}/contents/sdlc.yaml`. The portal writes `__board__` where the board goes, because the board does
   not exist yet when the portal builds the file; the tool puts the board (`org/projects/N`) there. An identical file
   is left alone and the commit that wrote it is returned. A different `sdlc.yaml` already in the repo is never
   overwritten (`sdlc_yaml_exists`). A branch that does not exist is not committed to (`branch_not_found`). A repo
   GitHub is still generating from a template is waited for briefly (about 7 seconds).
4. After the commit, in a repo Flo created, `commit_sdlc_yaml` adds the starter workflow `.github/workflows/test.yml`,
   which reports a check named `test`, so pull requests can merge from the start. It runs `npm test` when there is a
   `package.json` and otherwise passes with a warning; the product team replaces that step. The tests have an empty PostgreSQL, the one installed
   on GitHub's runner, in `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`. A repo that has an earlier starter workflow
   keeps it. Tests that need a database are skipped there, and Cody says so in the pull request, until somebody who may write to the
   repo gives the workflow the `env` and the step that starts the database. A repo whose template
   already has workflows keeps those and gets none. The tool answers `workflow: {added, path, reason}`.
   It also adds the two files Tessa and Thanos start their jobs with ([docs/agent-ci-jobs.md](../../docs/agent-ci-jobs.md)) and answers
   `jobs: {repo, branch, state, url?, reason?}`. `failed` is said and does not stop onboarding.
5. It then protects the default branch with the ruleset `fleet-default-branch`: a pull request with one approval,
   approvals dismissed on new commits, the status check `test`, no force push and no deletion. In a repo Flo or the
   portal created only the repo's admins can get around it; on a repo that was there before, nobody can. It comes last
   so that it does not block the commits. The tool reads back the rules in force and answers `protection: {protected,
   branch, ruleset, reason}`. When the GitHub plan or the app's permission does not allow a ruleset, `protected` is
   false and `reason` says so. Pull requests cannot merge until a workflow reports a check named `test`.

## Whose repo it is

Every tool that changes a repo first finds out whose it is, and changes nothing otherwise.

- **Made by Flo for this product.** She sets the topics `fleet-created` and `fleet-made-<mark>` on a repo when she creates
  it. `mark` is the product's own random value from the portal, so a second try after a failure still knows the repo, and
  another product's repo is not taken for this one's.
- **Proven to be the team's.** The wake holds `ownership: {code_sha256, issued_at, expires_at}` when a person asked the
  portal to check a one-time code. The tool reads the repo's issues, newest first, for one that holds the code with that
  hash, opened between those times and never edited, and asks GitHub whether its author, a person, has admin permission on
  the repo. It answers `ownership: {proven, login, issue, code}`. The portal compares the code, which Flo was never given,
  with its own. Nothing else an issue says is passed on.
- **Anyone else's.** `repo_exists`, or `ownership_not_proven` when the check found no such issue or GitHub could not be
  asked. The answer says nothing else about the repo.

A proven repo gets no workflow. `protection.protected` then only says whether merging needs someone else's approval (as `check_default_branches` does), unless
the portal set `protectExisting`: a person also said yes to protecting it, and Flo passes `protect_existing: true`.

Flo then ends its final answer with one fenced json block:

```json
{"onboarding": {"repo": "acme/acme-widgets", "repoExisted": false, "board": "acme/projects/7", "boardUrl": "https://github.com/orgs/acme/projects/7", "sdlcCommit": "<sha>", "branchProtected": true, "jobs": {"repo": "acme/acme-widgets", "branch": "main", "state": "ready"}, "ownership": null}}
```

When a tool stopped onboarding, the block is `{"onboarding": {"repo", "stopped", "ownership"}}` with the tool's error code.

The portal records onboarding as done only when that block names the repo, the board and the commit. Otherwise the
product's Flo run is failed with a plain reason, such as "Flo's run r1 in the factory finished, but no repo was
created for Acme Widgets.", and the fleet admin can start Flo again. Every tool is safe to repeat, so starting again
picks up where the last run stopped.

**An existing product.** When someone enables an existing product in the portal, the chat asks whether to protect the repo's
default branch. Only after a yes, and with the repo's ownership to check as above, does the wake hold
`branchProtection: {repo, confirmedBy, confirmedAt, ownership}`, and Flo calls `protect_default_branch` `{repo, confirmed_by,
ownership}`, which adds the ruleset above and changes nothing else.

Without a yes, the wake holds `branchCheck: {repos}` instead, and so does the wake for the go on an approved map, so the answer
is renewed. Flo calls `check_default_branches` `{repos}`. It only reads, so it needs no proof of ownership, and answers
`branches: [{repo, protected, reason}]`. `protected` is true when merging needs a pull request, one approval, and a new
approval after new commits; a missing status check is named but does not count. It is null when GitHub does not say, as
for branch protection of the older kind (not a ruleset), whose approval rule GitHub does not show to Flo. An unprotected repo is a
warning: the portal shows it, and work carries on.

**The files Tessa and Thanos start their jobs with.** The wake of an existing product holds `fleetWorkflows: {repo}`, at each go too.
Flo calls `add_fleet_workflows` `{repo, registered?, ownership?}`. The wake says that the
repo is `registered` for the product, where agents open pull requests anyway, or holds `ownership`, and the tool checks that
as `check_repo_access` does before it offers anything. When the default branch holds both files exactly, `jobs.state` is `ready`. Otherwise she opens one
pull request with them (`pull-request`, with its `url`), which a person merges. A pull request a person closed is not opened again (`closed`).
The text of the files is in `fleet_workflows.py`; a new text makes a new pull request.

**The board of an existing product.** Flo keeps the stories on the board that `sdlc.yaml` on the default branch names (`backlog.project`). While the portal has no board
recorded for an existing product, its wake holds `boardSetup: {repo, registered?, admin_connected?, ownership?, title?, columns?, template_project?, product?}`, and
Flo calls `find_or_make_board` with it. The answer is `boardSetup: {repo, branch, state, board?, boardUrl?, commit?, url?, waits?, merged?, reason?}`:

- `sdlc.yaml` names a board that Flo can see: `ready`, with the board and the file's commit. Nothing is changed.
- `sdlc.yaml` names none (such as one that says Jira), or one she cannot see: `failed`, with exactly what to change. The file is never overwritten.
- There is no `sdlc.yaml`: when a pull request of hers for it was closed, see below. Otherwise she makes a board linked to the repo (or takes the linked one with that title; the columns of one that holds items stay), opens one
  pull request with the file from `fleet/sdlc-yaml`, and merges it: `ready`. Connecting the product is the yes for this one file, and the portal says so where a product is connected.

The tool writes the file itself. From outside come only the product's id, name and people (`product`), each quoted; any other key is refused. So whoever steers Flo can at most
add this standard file to a repo where her app is installed.

She merges it only when all of this is true:

- An admin of the repo connected the product and was told about this file before: `admin_connected`, and with `ownership` also that the one-time code is an admin's.
  `admin_connected` is the portal's word, passed on by Flo. The tool cannot check it. It has the same trust as `go_at` of `flow-ops`.
- The pull request is hers: opened by her own app, from `fleet/sdlc-yaml`, one commit with one parent, one new file. She reads what that commit does, not what the pull request shows.
- `sdlc.yaml` at exactly the commit she merges is, letter for letter, what the tool writes for this board. Whoever may write to the repo can change her branch, before or after she
  opens the pull request. Then a person merges, and the reason names the settings that differ. Lines she cannot name, such as a quoted key, are said too. A board that the branch names counts only when it is
  linked to the repo and her own pull request is open.
- No check failed or still runs. In a repo that has checks or workflows she also waits four minutes after the last change of the pull request, because a quick check can be through
  before the others show up.
- GitHub calls it `clean`.

 She changes no protection and goes around none. Otherwise the answer is
`pull-request` with its `url`, `waits` (`checks`: she looks again; `person`: a person merges it) and the `reason`. The portal sends the same wake again later, and once the file is on
the default branch the answer is `ready`. A pull request a person closed is not opened again (`closed`): a person reopens and merges it, and the portal has Flo look in the same way.
With `merged: true` it was merged and `sdlc.yaml` was removed later: a person adds the file again. Neither makes a board.

**A test workflow for a repo that has none.** Flo merges nothing without a check. When an approved map waits in a repo without a workflow, she calls
`add_test_workflow` `{repo, registered}`. It opens one pull request with the starter workflow, on `fleet/test-workflow`. Rev reviews it and the merge gate decides, as for
any other. It answers `state` and, when it could not, `checks` and `needs` for `flow_ops_next_step`. One that a person closed is not opened again.

**Whose existing repo it is.** The portal registers an existing product's repo only after someone who may write to it posted
the product's one-time code there. The wake then holds `repoAccess: {repo, ownership}`, and Flo calls `check_repo_access`
`{repo, ownership}` before anything else. It makes the same check as above, reads only, and takes write permission as well
as admin, because nothing in the repo changes. Its answer adds `permission` to `ownership`. A proof by someone who may only
write does not count for the tools that change a repo: those check for admin themselves.
The same wake holds `branchCheck` when no one said yes to protection, so Flo looks at that repo's branch right after the check.

## How the tools reach GitHub

Each call goes to `$GITHUB_BASE_URL` (the factory's gatekeeper-egress) with `Authorization: Bearer
$FACTORY_RUN_TOKEN`. The egress puts Flo's own GitHub App installation token on the call, for the organization the
path names (`/orgs/{org}/...`, `/repos/{org}/...`) or, for GraphQL, the `X-GitHub-Org` header. The skill never holds
or prints a GitHub token. Calls time out after 20 seconds.

## Permissions

Flo's GitHub App needs, on the organization:

- **Administration (write)**, to create a repo, set its topics and the default branch ruleset. Without it: "Flo's GitHub App cannot create repos in {org}: it needs
  Administration (write) there."
- **Organization projects (write)**, to create and link the board.
- **Contents (write)**, to commit `sdlc.yaml`.
- **Issues (read)** and Metadata (read), to check who posted a one-time code.
- **Pull requests (write)**, to offer the two job files or the test workflow to a repo that existed already.
- **Workflows (write)**, to add the starter workflow and the job files. New apps ask for it. An app that already exists
  needs it added by the person who manages the app and accepted by the organization's owner, both on GitHub. Without it
  everything else is done, and the answer says the workflow was not added and how to fix that.

## Errors

Every tool answers JSON. A failure is `{"ok": false, "error": <code>, "status": <GitHub status or 0>, "reason":
<plain sentence>}`. The codes are listed in [fleet-skill.yaml](fleet-skill.yaml). Every tool takes `dryRun: true`
and then calls nothing and returns what it would send.

## Tests

`python3 -m unittest discover` in this folder. The tests run each tool against a fake GitHub server.
