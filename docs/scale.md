# Scale: GitHub-call budget

Process rule: [`process/scale.md`](../process/scale.md). Reference paths: `portal/src/fleet/`. The budget test is
`portal/test/scale.test.ts`.

A GitHub call is one request that names one repo (get issue, get pull, get diff, get `sdlc.yaml`, list open pulls
on that repo, list checks, patch issue, post review). Portal registry and config reads are not GitHub calls.

## One story start

| Step | GitHub call | Repo |
|---|---|---|
| Read that repo's `sdlc.yaml` | `getFile` | the story's repo |
| Read the story | `getIssue` | the story's repo |
| Mark the story in progress | `patchIssue` | the story's repo |

**Budget: 3 calls.** Same at 1 fleet repo and at 300 fleet repos.

## One review round

Default `review.juror_count` is 3. Each juror fetches the diff of the named pull request.

| Step | GitHub calls | Repo |
|---|---|---|
| Read that repo's `sdlc.yaml` | 1 | the PR's repo |
| Read the pull request | 1 | the PR's repo |
| Read the diff (Rev) | 1 | the PR's repo |
| Read the diff (each juror) | `juror_count` | the PR's repo |
| Read the story | 1 | the PR's repo |
| Read checks on the head | 1 | the PR's repo |
| Post the verdict | 1 | the PR's repo |

**Budget: 6 + `juror_count` calls** (9 at the default). Same at 1 fleet repo and at 300 fleet repos.

## Recovery after un-pause

`fleet-resumed` starts a `recovery-scan`. One run touches at most `recovery.products_per_run` products (default 1)
and lists open pull requests only in those products' repos, at most `recovery.prs_per_repo` each (default 20).
The run returns a cursor; the next wake resumes. Completing a 300-repo fleet takes 300 bounded runs at the
default, never one serial pass.

**Budget per run: `products_per_run` × repos on those products** list calls (1 at the v1 default).

## Adding a repo

Register the product in the portal. Agents resolve settings with `GET /api/repos/{owner}/{name}` (or the
in-process `settingsForRepo` lookup) at event time. The address needs the agent's service credential
([portal-sign-in.md](portal-sign-in.md), "Agents"). No fleet-wide environment blob is rebuilt, and the agents
are not redeployed.
