# onboard-product

Flo's skill for onboarding a brand-new product on a factory ([docs/guided-setup.md](../../docs/guided-setup.md),
"A brand-new product on a factory"). When the Product Portal saves a brand-new product, it wakes Flo with an
`onboarding` object that holds everything Flo needs: the organization, repo name, visibility, template, base branch and the exact `sdlc.yaml` text. Flo does not invent any of these.

Flo calls the tools in this order:

1. `check_product_repo` `{org, name, visibility, base_branch?, mark, ownership?}`: reads the repo the person's GitHub sign-in in the
   portal created. It creates nothing. A missing repo is `repo_not_found`: a person creates it on the product's page, which needs the
   factory's registration app (fleet setup). A repo that was not made for this product stops onboarding (`repo_exists`) unless `ownership`
   proves that it is the team's (`existed: true`). A repo more people can see than were asked for is refused
   (`repo_visibility_mismatch`), and one whose default branch is not `base_branch` is `base_branch_mismatch`.
2. `commit_sdlc_yaml` `{repo, branch, content, message, mark, ownership?}`: the portal has the factory write `sdlc.yaml` into a new
   repo, so it is usually there already. An identical file is left alone and the commit that wrote it is returned. A different one is
   never overwritten (`sdlc_yaml_exists`). A missing one is written, unless the branch rules ask for a pull request (`commit_refused`).
3. In a repo made for the product it then adds what is missing of `.github/workflows/test.yml` (reports the check `test`; only when
   the repo has no workflow) and the two files Tessa and Thanos start their jobs with
   ([docs/agent-ci-jobs.md](../../docs/agent-ci-jobs.md)). It answers `workflow: {added, path, reason}` and `jobs: {repo, branch,
   state, url?, reason?}`. `failed` is said and does not stop onboarding.
4. It reads the rules in force on the default branch and answers `protection: {protected, branch, ruleset, reason}`. The factory sets
   the ruleset `fleet-default-branch` on a repo it creates. Flo never writes a rule: where one is missing, a person adds it.

## Whose repo it is

Every tool that changes a repo first finds out whose it is, and changes nothing otherwise.

- **Made for this product.** The portal has the factory set the topics `fleet-created` and `fleet-made-<mark>` on a repo it creates.
  `mark` is the product's own random value, so another product's repo is not taken for this one's.
- **Proven to be the team's.** The wake holds `ownership: {code_sha256, issued_at, expires_at}` when a person asked the
  portal to check a one-time code. The tool reads the repo's issues, newest first, for one that holds the code with that
  hash, opened between those times and never edited, and asks GitHub whether its author, a person, has admin permission on
  the repo. It answers `ownership: {proven, login, issue, code}`. The portal compares the code, which Flo was never given,
  with its own. Nothing else an issue says is passed on.
- **Anyone else's.** `repo_exists`, or `ownership_not_proven` when the check found no such issue or GitHub could not be
  asked. The answer says nothing else about the repo.

A proven repo gets no workflow and keeps its branch rules. `protection.protected` says whether merging needs someone else's approval
(as `check_default_branches` does).

Flo then ends its final answer with one fenced json block:

```json
{"onboarding": {"repo": "acme/acme-widgets", "repoExisted": false, "sdlcCommit": "<sha>", "branchProtected": true, "jobs": {"repo": "acme/acme-widgets", "branch": "main", "state": "ready"}, "ownership": null}}
```

When a tool stopped onboarding, the block is `{"onboarding": {"repo", "stopped", "ownership"}}` with the tool's error code.

The portal records onboarding as done only when that block names the repo and the commit. Otherwise the
product's Flo run is failed with a plain reason, such as "Flo's run r1 in the factory finished, but no repo was
created for Acme Widgets.", and the fleet admin can start Flo again. Every tool is safe to repeat, so starting again
picks up where the last run stopped.

**An existing product.** Its branch rules are its own. A wake can still hold `branchProtection: {repo, confirmedBy, confirmedAt,
ownership}`; Flo calls `protect_default_branch`, which changes nothing and answers what is protected and what a person has to add.

Otherwise the wake holds `branchCheck: {repos}` instead, and so does the wake for the go on an approved map, so the answer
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

**The sdlc.yaml of an existing product.** While the portal has no `sdlc.yaml` commit recorded for an existing product, its wake holds
`sdlcSetup: {repo, registered?, admin_connected?, ownership?, product}`, and Flo calls `find_or_add_sdlc_yaml` with it. The answer is
`sdlcSetup: {repo, branch, state, commit?, url?, waits?, merged?, reason?}`:

- There is an `sdlc.yaml`: `ready`, with the file's commit. Nothing is changed.
- There is none: when a pull request of hers for it was closed, see below. Otherwise she opens one pull request with the file from
  `fleet/sdlc-yaml`, and merges it: `ready`. Connecting the product is the yes for this one file, and the portal says so where a product is connected.

The tool writes the file itself. From outside come only the product's id, name and people (`product`), each quoted; any other key is refused. So whoever steers Flo can at most
add this standard file to a repo where her app is installed.

She merges it only when all of this is true:

- An admin of the repo connected the product and was told about this file before: `admin_connected`, and with `ownership` also that the one-time code is an admin's.
  `admin_connected` is the portal's word, passed on by Flo. The tool cannot check it. It has the same trust as `go_at` of `flow-ops`.
- The pull request is hers: opened by her own app, from `fleet/sdlc-yaml`, one commit with one parent, one new file. She reads what that commit does, not what the pull request shows.
- `sdlc.yaml` at exactly the commit she merges is, letter for letter, what the tool writes for this repo. Whoever may write to the repo can change her branch, before or after she
  opens the pull request. Then a person merges, and the reason names the settings that differ. Lines she cannot name, such as a quoted key, are said too.
- No check failed or still runs. In a repo that has checks or workflows she also waits four minutes after the last change of the pull request, because a quick check can be through
  before the others show up.
- GitHub calls it `clean`.

 She changes no protection and goes around none. Otherwise the answer is
`pull-request` with its `url`, `waits` (`checks`: she looks again; `person`: a person merges it) and the `reason`. The portal sends the same wake again later, and once the file is on
the default branch the answer is `ready`. A pull request a person closed is not opened again (`closed`): a person reopens and merges it, and the portal has Flo look in the same way.
With `merged: true` it was merged and `sdlc.yaml` was removed later: a person adds the file again.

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

Flo's GitHub App has no Administration and no organization permission. It needs, on its repos:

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
