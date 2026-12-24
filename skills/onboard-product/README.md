# onboard-product

Flow's skill for onboarding a brand-new product on a factory ([docs/guided-setup.md](../../docs/guided-setup.md),
"A brand-new product on a factory"). When the Product Portal saves a brand-new product, it wakes Flow with an
`onboarding` object that holds everything Flow needs: the organization, repo name, visibility, template, board title,
board columns, board template, base branch and the exact `sdlc.yaml` text. Flow does not invent any of these.

Flow calls the tools in this order:

1. `create_product_repo` `{org, name, visibility, description, template?, base_branch?}`: `POST /orgs/{org}/repos`
   (with `auto_init: true`, so the default branch exists), or `POST /repos/{template}/generate` when a template repo
   is set. A repo of that name that already exists is read and returned with `existed: true` and a note saying Flow
   did not create it. When the repo's default branch is not `base_branch`, it answers `base_branch_mismatch` plainly.
2. `create_linked_board` `{org, repo, title, columns[], template_project?}`: reuses a board with that title only when
   it is already linked to the repo (`existed: true`). Otherwise it creates one already linked to the repo (or copies
   the template board and links it). A board elsewhere in the org with the same title is never touched. It sets the
   Status options to the columns; options that stay keep their ids.
3. `commit_sdlc_yaml` `{repo, branch, content, message, board}`: writes `sdlc.yaml` with
   `PUT /repos/{repo}/contents/sdlc.yaml`. The portal writes `__board__` where the board goes, because the board does
   not exist yet when the portal builds the file; the tool puts the board (`org/projects/N`) there. An identical file
   is left alone and the commit that wrote it is returned. A different `sdlc.yaml` already in the repo is never
   overwritten (`sdlc_yaml_exists`). A branch that does not exist is not committed to (`branch_not_found`). A repo
   GitHub is still generating from a template is waited for briefly (about 7 seconds).

Flow then ends its final answer with one fenced json block:

```json
{"onboarding": {"repo": "acme/acme-widgets", "repoExisted": false, "board": "acme/projects/7", "boardUrl": "https://github.com/orgs/acme/projects/7", "sdlcCommit": "<sha>"}}
```

The portal records onboarding as done only when that block names the repo, the board and the commit. Otherwise the
product's Flow run is failed with a plain reason, such as "Flow's run r1 in the factory finished, but no repo was
created for Acme Widgets.", and the fleet admin can start Flow again. Every tool is safe to repeat, so starting again
picks up where the last run stopped.

## How the tools reach GitHub

Each call goes to `$GITHUB_BASE_URL` (the factory's gatekeeper-egress) with `Authorization: Bearer
$FACTORY_RUN_TOKEN`. The egress puts Flow's own GitHub App installation token on the call, for the organization the
path names (`/orgs/{org}/...`, `/repos/{org}/...`) or, for GraphQL, the `X-GitHub-Org` header. The skill never holds
or prints a GitHub token. Calls time out after 20 seconds.

## Permissions

Flow's GitHub App needs, on the organization:

- **Administration (write)**, to create repos. Without it: "Flow's GitHub App cannot create repos in {org}: it needs
  Administration (write) there."
- **Organization projects (write)**, to create and link the board.
- **Contents (write)**, to commit `sdlc.yaml`.

## Errors

Every tool answers JSON. A failure is `{"ok": false, "error": <code>, "status": <GitHub status or 0>, "reason":
<plain sentence>}`. The codes are listed in [fleet-skill.yaml](fleet-skill.yaml). Every tool takes `dryRun: true`
and then calls nothing and returns what it would send.

## Tests

`python3 -m unittest discover` in this folder. The tests run each tool against a fake GitHub server.
