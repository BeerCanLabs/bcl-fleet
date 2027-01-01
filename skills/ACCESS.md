# What the fleet's skills ask for

Written by `python3 scripts/skill-access.py` from the code of each skill's tools. Do not edit by hand. CI fails when it is
out of date, when a tool needs a GitHub permission its `fleet-skill.yaml` does not declare, and when the portal actions in
its `skill.yaml` are not exactly the calls its tools and commands make.

`{}` stands for a value. Every GraphQL call is `POST /graphql`; its operations are listed by name.

**Every call is also an action in the `skill.yaml` of a skill the agent adopts**, for a factory that refuses what is not declared.
What an agent is told to do without a tool (a rethink note, a deploy record) is in the skill named for it under "What agents are
told to do without a tool"; in the factory's shared runtime it needs a tool first. A factory looks at all actions of an agent's skills together, so a call left out here is refused there. `**` in an
action stands for the rest of a path.

**`POST /graphql` is one action for everything GitHub offers there.** A factory looks at the address and not at the
operation, so an agent that has it could also send a merge or an approval that way, as far as its GitHub App's permissions
allow. Branch protection is what stops that. Flo and Cody have it.

## aws-deploy

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/actions/artifacts/{}/zip`, `GET /repos/{}/actions/runs/{}`, `GET /repos/{}/actions/runs/{}/artifacts`, `GET /repos/{}/actions/workflows/{}/runs`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/.github/workflows/{}`, `GET /repos/{}/contents/Dockerfile`
- GitHub writes: `POST /repos/{}/actions/workflows/{}/dispatches`
- Product Portal, tools: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`
- Product Portal, commands: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`, `PUT /api/agent/products/{}/turns/{}`
- GitHub permissions the tools need: `actions: write`, `checks: read`, `contents: read`, `metadata: read`, `statuses: read`

## board-ops

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- GitHub permissions the tools need: `checks: read`, `contents: read`, `issues: read`, `metadata: read`, `pull_requests: read`, `statuses: read`
- Declared beyond the tools: `issues: write`, `organization_projects: write`

## cloud-deploy

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/actions/artifacts/{}/zip`, `GET /repos/{}/actions/runs/{}`, `GET /repos/{}/actions/runs/{}/artifacts`, `GET /repos/{}/actions/workflows/{}/runs`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/.github/workflows/{}`, `GET /repos/{}/contents/Dockerfile`
- GitHub writes: `POST /repos/{}/actions/workflows/{}/dispatches`
- Product Portal, tools: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`
- Product Portal, commands: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`, `PUT /api/agent/products/{}/turns/{}`
- GitHub permissions the tools need: `actions: write`, `checks: read`, `contents: read`, `metadata: read`, `statuses: read`

## epic-map

- Declared beyond the tools: `contents: write`, `issues: write`, `pull_requests: write`

## flow-ops

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/commits/{}/statuses`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/.github/workflows`, `GET /repos/{}/contents/Dockerfile`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/git/ref/heads/{}`, `GET /repos/{}/issues`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `DELETE /repos/{}/issues/{}/labels/{}`, `PATCH /repos/{}/git/refs/heads/fleet/epic-map-{}-{}`, `PATCH /repos/{}/issues/{}`, `PATCH /repos/{}/pulls/{}`, `POST /repos/{}/git/commits`, `POST /repos/{}/git/refs`, `POST /repos/{}/git/trees`, `POST /repos/{}/issues`, `POST /repos/{}/issues/{}/comments`, `POST /repos/{}/issues/{}/labels`, `POST /repos/{}/pulls`, `PUT /repos/{}/contents/docs/epic-maps/epic-{}.json`, `PUT /repos/{}/contents/docs/epic-maps/epic-{}.yaml`, `PUT /repos/{}/pulls/{}/merge`
- GraphQL queries: `organization.projectV2`, `repository.issue`
- GraphQL mutations: `addProjectV2ItemById`, `updateProjectV2ItemFieldValue`
- Product Portal, tools: `GET /api/agent/products/{}/environment`, `GET /api/products/{}/epic-reviews/{}`, `GET /api/products/{}/map-approvals/{}`, `GET /api/products/{}/stories`, `POST /api/products/{}/map-steps/{}`, `POST /api/products/{}/ready`, `POST /api/products/{}/stories/close-phase`, `POST /api/products/{}/stories/demo-check`, `POST /api/products/{}/stories/finish`, `POST /api/products/{}/stories/next`, `POST /api/products/{}/stories/next-round`, `POST /api/products/{}/stories/waiting`, `POST /api/runs/finish`
- GitHub permissions the tools need: `checks: read`, `contents: write`, `issues: write`, `metadata: read`, `organization_projects: write`, `pull_requests: write`, `statuses: read`

## onboard-product

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits`, `GET /repos/{}/commits/{}`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/contents/`, `GET /repos/{}/contents/.github/workflows`, `GET /repos/{}/contents/.github/workflows/{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `POST /orgs/{}/repos`, `POST /repos/{}/generate`, `POST /repos/{}/git/refs`, `POST /repos/{}/pulls`, `POST /repos/{}/rulesets`, `PUT /repos/{}/contents/.github/workflows/test.yml`, `PUT /repos/{}/contents/.github/workflows/{}`, `PUT /repos/{}/contents/sdlc.yaml`, `PUT /repos/{}/pulls/{}/merge`, `PUT /repos/{}/topics`
- GraphQL queries: `node.ProjectV2`, `organization.id`, `organization.projectV2`, `organization.projectsV2`, `repository.issues`, `repository.projectsV2`, `viewer.login`
- GraphQL mutations: `copyProjectV2`, `createProjectV2`, `linkProjectV2ToRepository`, `updateProjectV2Field`
- GitHub permissions the tools need: `administration: write`, `checks: read`, `contents: write`, `issues: read`, `metadata: read`, `organization_projects: write`, `pull_requests: write`, `statuses: read`, `workflows: write`

## plan-ops

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/contents/Dockerfile`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`
- GitHub writes: `DELETE /repos/{}/issues/{}/labels/{}`, `PATCH /repos/{}/issues/{}`, `POST /repos/{}/issues`, `POST /repos/{}/issues/{}/comments`, `POST /repos/{}/issues/{}/labels`
- Product Portal, tools: `GET /api/products/{}/map-approvals/{}`
- GitHub permissions the tools need: `contents: read`, `issues: write`, `metadata: read`

## qa

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/actions/artifacts/{}/zip`, `GET /repos/{}/actions/runs/{}`, `GET /repos/{}/actions/runs/{}/artifacts`, `GET /repos/{}/actions/workflows/{}/runs`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/commits/{}/statuses`, `GET /repos/{}/contents/.github/workflows/{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `POST /repos/{}/actions/workflows/{}/dispatches`, `POST /repos/{}/issues/{}/comments`
- Product Portal, tools: `GET /api/agent/products/{}/deployments/{}`, `GET /api/agent/products/{}/environment`, `POST /api/agent/products/{}/turns/{}/release`, `POST /api/demos/{}/{}/sign-offs`
- Product Portal, commands: `GET /api/agent/products/{}/deployments/{}`, `GET /api/agent/products/{}/environment`, `POST /api/agent/products/{}/turns/{}/release`, `PUT /api/agent/tessa-setup`
- GitHub permissions the tools need: `actions: write`, `checks: read`, `contents: read`, `issues: read`, `metadata: read`, `pull_requests: write`, `statuses: read`

## qa-browser

- Declared beyond the tools: `contents: read`, `issues: read`, `pull_requests: write`

## qa-load

- Declared beyond the tools: `contents: read`, `issues: write`, `pull_requests: write`

## review

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/docs/epic-maps/epic-{}.{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `POST /repos/{}/issues/{}/comments`, `POST /repos/{}/pulls/{}/reviews`
- Product Portal, tools: `PUT /api/products/{}/epic-reviews/{}`
- Factory, for its own run: `GET /subagents`, `GET /subagents/runs/{}`, `POST /subagents/runs/{}/cancel`, `POST /subagents/spawn`
- GitHub permissions the tools need: `checks: read`, `contents: read`, `issues: write`, `metadata: read`, `pull_requests: write`, `statuses: read`

## rules

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/{}`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`
- GitHub permissions the tools need: `contents: read`, `metadata: read`, `pull_requests: read`

## self-check

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`
- GitHub writes: `PATCH /repos/{}/pulls/{}`, `POST /repos/{}/pulls`
- GraphQL mutations: `convertPullRequestToDraft`, `markPullRequestReadyForReview`
- GitHub permissions the tools need: `contents: write`, `issues: read`, `metadata: read`, `pull_requests: write`

## stories

- Product Portal, tools: `GET /api/products/{}/stories`, `POST /api/products/{}/stories/close-phase`, `POST /api/products/{}/stories/demo-check`, `POST /api/products/{}/stories/finish`, `POST /api/products/{}/stories/next`, `POST /api/products/{}/stories/next-round`, `POST /api/products/{}/stories/waiting`, `POST /api/runs/finish`

## tally

Its tools ask nothing of GitHub, the portal or the factory.

## triage

- Product Portal, tools: `GET /api/small-work`, `GET /api/small-work/{}`, `POST /api/small-work`, `POST /api/small-work/{}/size-check`, `POST /api/small-work/{}/start`
- Declared beyond the tools: `issues: read`

## What agents are told to do without a tool

From `skills/agent-calls.txt`, kept by hand from the agents' instructions. "Lacks" compares all of an agent's writes and its
tools' calls with the least its GitHub App is created with. An app can hold more.

`git push` is no action here. The factory's shared runtime has no git, so no agent can make it there yet
(docs/it/install-path.md, "What agents cannot do on a factory yet").

### flow

In the actions of `stories`, with what every agent reads in `rules`.

- `GET /repos/{}/commits/{}/check-runs` (checks: read): whether the checks of a head are green ([workflow.md](../process/workflow.md))
- `GET /repos/{}/commits/{}/status` (statuses: read): the same, for commit statuses ([workflow.md](../process/workflow.md))
- `GraphQL board queries` (organization_projects: read): the items and columns of the board ([work-online.md](../process/work-online.md))

### cody

In the actions of `self-check`, with what every agent reads in `rules`.

- `git push` (contents: write): the branch of a story ([work-online.md](../process/work-online.md))
- `POST /repos/{}/pulls` (pull_requests: write): a draft pull request on the first push ([workflow.md](../process/workflow.md))
- `PATCH /repos/{}/pulls/{}` (pull_requests: write): the handoff note and the open questions in its text; closes it for a rethink ([workflow.md](../process/workflow.md))
- `POST /repos/{}/issues/{}/comments` (issues: write): the rethink note on the story ([workflow.md](../process/workflow.md))
- **The minimum of its GitHub App lacks:** `checks: read` (only for the merge gate of board-ops, which is Flo's to call); `statuses: read` (only for the merge gate of board-ops, which is Flo's to call)

### rev

In the actions of `review`, with what every agent reads in `rules`.

- `GET /repos/{}/commits/{}/check-runs` (checks: read): CI is green before an approval ([quality-dial.md](../process/quality-dial.md))
- `GET /repos/{}/commits/{}/status` (statuses: read): the same, for commit statuses ([quality-dial.md](../process/quality-dial.md))

### archie

In the actions of `triage`, with what every agent reads in `rules`.

- **The minimum of its GitHub App lacks:** `pull_requests: read` (only when rules_check_change is given a pull request; Archie opens none)

### tessa

In the actions of `qa`, with what every agent reads in `rules`.

- `POST /repos/{}/issues/{}/comments` (pull_requests: write): pass or fail for each criterion, on the pull request ([fleet-skill.yaml](../skills/qa/fleet-skill.yaml))
- `PATCH /repos/{}/issues/comments/{}` (pull_requests: write): the same comment on a second run ([fleet-skill.yaml](../skills/qa-browser/fleet-skill.yaml))
- `GET /repos/{}/commits/{}/statuses` (statuses: read): where the preview of a pull request is ([github.ts](../qa/src/github.ts))

### thanos

In the actions of `aws-deploy` and `cloud-deploy`, with what every agent reads in `rules`.

- `POST /repos/{}/statuses/{}` (statuses: write): the result of a deploy ([pr-post.ts](../thanos/src/pr-post.ts))
- `POST /repos/{}/issues/{}/comments` (issues: write): the deploy record on the pull request ([pr-post.ts](../thanos/src/pr-post.ts))
- `PATCH /repos/{}/issues/comments/{}` (issues: write): the same comment after the next deploy ([pr-post.ts](../thanos/src/pr-post.ts))
- `POST /repos/{}/issues` (issues: write): a ticket for a problem ([roles.md](../process/roles.md))
- `GET /repos/{}/actions/runs/{}` (actions: read): workflow runs and their jobs, when a deploy fails ([roles.md](../process/roles.md))
- `GET /repos/{}/actions/jobs/{}` (actions: read): one job and its log ([roles.md](../process/roles.md))
- `GET /repos/{}/commits/{}/status` (statuses: read): the state of a commit ([roles.md](../process/roles.md))
- `GET /repos/{}/commits/{}/check-runs` (checks: read): the same, for checks ([roles.md](../process/roles.md))
