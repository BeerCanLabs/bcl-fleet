# What the fleet's skills ask for

Written by `python3 scripts/skill-access.py` from the code of each skill's tools. Do not edit by hand. CI fails when it is
out of date, when a tool needs a GitHub permission its `fleet-skill.yaml` does not declare, and when the portal actions in
its `skill.yaml` are not exactly the calls its tools and commands make.

`{}` stands for a value. Every GraphQL call is `POST /graphql`; its operations are listed by name.

**GitHub calls are listed here and not as actions in `skill.yaml`, on purpose.** On a factory that enforces declared
actions, the first GitHub action any skill of an agent declares makes the factory refuse all other GitHub writes of that
agent. Agents also write to GitHub without a tool (comments, labels, card moves, merges), so a list of only the tools'
writes would stop them. "Declared beyond the tools" names the permissions for that work.

## aws-deploy

- Product Portal, tools: `GET /api/agent/products/{}/environment`
- Product Portal, commands: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`, `PUT /api/agent/products/{}/turns/{}`

## board-ops

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- GitHub permissions the tools need: `checks: read`, `contents: read`, `issues: read`, `metadata: read`, `pull_requests: read`, `statuses: read`
- Declared beyond the tools: `issues: write`, `organization_projects: write`

## cloud-deploy

- Product Portal, tools: `GET /api/agent/products/{}/environment`
- Product Portal, commands: `DELETE /api/agent/products/{}/infrastructure/{}`, `GET /api/agent/products/{}/environment`, `GET /api/agent/products/{}/results`, `PUT /api/agent/products/{}/cicd-job`, `PUT /api/agent/products/{}/deployments/{}`, `PUT /api/agent/products/{}/infrastructure/{}`, `PUT /api/agent/products/{}/previews`, `PUT /api/agent/products/{}/turns/{}`

## epic-map

- Declared beyond the tools: `contents: write`, `issues: write`, `pull_requests: write`

## onboard-product

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits`, `GET /repos/{}/contents/`, `GET /repos/{}/contents/.github/workflows`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `POST /orgs/{}/repos`, `POST /repos/{}/generate`, `POST /repos/{}/rulesets`, `PUT /repos/{}/contents/.github/workflows/test.yml`, `PUT /repos/{}/contents/sdlc.yaml`, `PUT /repos/{}/topics`
- GraphQL queries: `node.ProjectV2`, `organization.id`, `organization.projectV2`, `organization.projectsV2`, `repository.issues`, `repository.projectsV2`
- GraphQL mutations: `copyProjectV2`, `createProjectV2`, `linkProjectV2ToRepository`, `updateProjectV2Field`
- GitHub permissions the tools need: `administration: write`, `contents: write`, `issues: read`, `metadata: read`, `organization_projects: write`, `workflows: write`

## qa

- GitHub reads: `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/reviews`
- Product Portal, tools: `GET /api/agent/products/{}/environment`
- Product Portal, commands: `GET /api/agent/products/{}/deployments/{}`, `GET /api/agent/products/{}/environment`, `POST /api/agent/products/{}/turns/{}/release`, `PUT /api/agent/tessa-setup`
- GitHub permissions the tools need: `issues: read`, `metadata: read`, `pull_requests: read`
- Declared beyond the tools: `checks: read`, `contents: read`, `pull_requests: write`, `statuses: read`

## qa-browser

- Declared beyond the tools: `contents: read`, `issues: read`, `pull_requests: write`

## qa-load

- Declared beyond the tools: `contents: read`, `issues: write`, `pull_requests: write`

## review

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits/{}/check-runs`, `GET /repos/{}/commits/{}/status`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`, `GET /repos/{}/rules/branches/{}`
- Product Portal, tools: `PUT /api/products/{}/epic-reviews/{}`
- Factory, for its own run: `GET /subagents`, `GET /subagents/runs/{}`, `POST /subagents/runs/{}/cancel`, `POST /subagents/spawn`
- GitHub permissions the tools need: `checks: read`, `contents: read`, `issues: read`, `metadata: read`, `pull_requests: read`, `statuses: read`

## rules

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/{}`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`
- GitHub permissions the tools need: `contents: read`, `metadata: read`, `pull_requests: read`

## self-check

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/compare/{}...{}`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/contents/{}`, `GET /repos/{}/issues/{}`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/files`, `GET /repos/{}/pulls/{}/reviews`
- GitHub writes: `PATCH /repos/{}/pulls/{}`, `POST /repos/{}/pulls`
- GraphQL mutations: `convertPullRequestToDraft`, `markPullRequestReadyForReview`
- GitHub permissions the tools need: `contents: write`, `issues: read`, `metadata: read`, `pull_requests: write`

## stories

- Product Portal, tools: `GET /api/products/{}/stories`, `POST /api/products/{}/stories/close-phase`, `POST /api/products/{}/stories/finish`, `POST /api/products/{}/stories/next`, `POST /api/products/{}/stories/next-round`, `POST /api/runs/finish`

## tally

Its tools ask nothing of GitHub, the portal or the factory.

## triage

- Product Portal, tools: `GET /api/small-work`, `GET /api/small-work/{}`, `POST /api/small-work`, `POST /api/small-work/{}/size-check`, `POST /api/small-work/{}/start`
- Declared beyond the tools: `issues: read`

## What agents write without a tool

From `skills/agent-writes.txt`, kept by hand from the agents' instructions. With the tools' writes above, this is what would
have to be declared before a factory may refuse undeclared GitHub writes. "Lacks" compares all of an agent's work, tools
included, with the least its GitHub App is created with. An app can hold more.

### flow

- `POST /repos/{}/issues` (issues: write): opens the phase issue ([phases.md](../process/phases.md))
- `PATCH /repos/{}/issues/{}` (issues: write): closes the phase issue and keeps its record ([phases.md](../process/phases.md))
- `PATCH /repos/{}/issues/{}` (issues: write): opens a story again after a failed deploy ([workflow.md](../process/workflow.md))
- `POST /repos/{}/issues/{}/comments` (issues: write): handoff notes, and the map on the epic ([roles.md](../process/roles.md))
- `POST /repos/{}/issues/{}/comments` (issues: write): why a story stopped, and a failed QA run on the pull request ([fleet-skill.yaml](../skills/board-ops/fleet-skill.yaml))
- `POST /repos/{}/issues/{}/comments` (issues: write): budget messages on the phase issue ([fleet-skill.yaml](../skills/stories/fleet-skill.yaml))
- `POST /repos/{}/issues/{}/labels` (issues: write): epic-map:proposed ([epic-map.md](../process/epic-map.md))
- `POST /repos/{}/issues/{}/labels` (issues: write): blocked ([work-online.md](../process/work-online.md))
- `DELETE /repos/{}/issues/{}/labels/{}` (issues: write): takes back an approval label from someone who may not give it ([epic-map.md](../process/epic-map.md))
- `DELETE /repos/{}/issues/{}/labels/{}` (issues: write): takes off blocked ([fleet-skill.yaml](../skills/board-ops/fleet-skill.yaml))
- `PUT /repos/{}/pulls/{}/merge` (contents: write): merges when the gate passes ([workflow.md](../process/workflow.md))
- `GraphQL addProjectV2ItemById` (organization_projects: write): puts epics and stories on the board ([work-online.md](../process/work-online.md))
- `GraphQL updateProjectV2ItemFieldValue` (organization_projects: write): moves cards ([work-online.md](../process/work-online.md))
- `git push` (contents: write): the map's data file, picture and table ([fleet-skill.yaml](../skills/epic-map/fleet-skill.yaml))
- `POST /repos/{}/pulls` (pull_requests: write): the pull request with the map ([fleet-skill.yaml](../skills/epic-map/fleet-skill.yaml))

### cody

- `git push` (contents: write): the branch of a story ([work-online.md](../process/work-online.md))
- `POST /repos/{}/pulls` (pull_requests: write): a draft pull request on the first push ([workflow.md](../process/workflow.md))
- `PATCH /repos/{}/pulls/{}` (pull_requests: write): the handoff note and the open questions in its text; closes it for a rethink ([workflow.md](../process/workflow.md))
- `POST /repos/{}/issues/{}/comments` (issues: write): the rethink note on the story ([workflow.md](../process/workflow.md))
- **The minimum of its GitHub App lacks:** `checks: read` (only for the merge gate of board-ops, which is Flo's to call); `issues: write` (writes the rethink note on the story); `statuses: read` (only for the merge gate of board-ops, which is Flo's to call)

### rev

- `POST /repos/{}/pulls/{}/reviews` (pull_requests: write): approves the reviewed head ([quality-dial.md](../process/quality-dial.md))
- `POST /repos/{}/issues/{}/comments` (pull_requests: write): the round report on a pull request ([quality-dial.md](../process/quality-dial.md))
- `POST /repos/{}/issues/{}/comments` (issues: write): the round report on an epic ([fleet-skill.yaml](../skills/review/fleet-skill.yaml))
- **The minimum of its GitHub App lacks:** `issues: read` (reads the story and the epic it reviews; installer/src/definition.ts does list Issues: write as required for Rev); `issues: write` (posts the round report on an epic)

### archie

- `POST /repos/{}/issues` (issues: write): epics and stories ([roles.md](../process/roles.md))
- `PATCH /repos/{}/issues/{}` (issues: write): fixes an epic a review sent back ([roles.md](../process/roles.md))
- **The minimum of its GitHub App lacks:** `pull_requests: read` (only when rules_check_change is given a pull request; Archie opens none)

### tessa

- `POST /repos/{}/issues/{}/comments` (pull_requests: write): pass or fail for each criterion, on the pull request ([fleet-skill.yaml](../skills/qa/fleet-skill.yaml))
- `PATCH /repos/{}/issues/comments/{}` (pull_requests: write): the same comment on a second run ([fleet-skill.yaml](../skills/qa-browser/fleet-skill.yaml))

### thanos

- `POST /repos/{}/statuses/{}` (statuses: write): the result of a deploy ([pr-post.ts](../thanos/src/pr-post.ts))
- `POST /repos/{}/issues/{}/comments` (issues: write): the deploy record on the pull request ([pr-post.ts](../thanos/src/pr-post.ts))
- `PATCH /repos/{}/issues/comments/{}` (issues: write): the same comment after the next deploy ([pr-post.ts](../thanos/src/pr-post.ts))
- `POST /repos/{}/issues` (issues: write): a ticket for a problem ([roles.md](../process/roles.md))
