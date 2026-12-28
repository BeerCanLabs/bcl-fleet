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

- GitHub reads: `GET /repos/{}`, `GET /repos/{}/branches/{}`, `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/commits`, `GET /repos/{}/contents/.github/workflows`, `GET /repos/{}/contents/sdlc.yaml`, `GET /repos/{}/rules/branches/{}`
- GitHub writes: `POST /orgs/{}/repos`, `POST /repos/{}/generate`, `POST /repos/{}/rulesets`, `PUT /repos/{}/contents/.github/workflows/test.yml`, `PUT /repos/{}/contents/sdlc.yaml`, `PUT /repos/{}/topics`
- GraphQL queries: `node.ProjectV2`, `organization.id`, `organization.projectV2`, `organization.projectsV2`, `repository.issues`, `repository.projectsV2`
- GraphQL mutations: `copyProjectV2`, `createProjectV2`, `linkProjectV2ToRepository`, `updateProjectV2Field`
- GitHub permissions the tools need: `administration: write`, `contents: write`, `issues: read`, `metadata: read`, `organization_projects: write`, `workflows: write`

## qa

- GitHub reads: `GET /repos/{}/collaborators/{}/permission`, `GET /repos/{}/issues/{}/comments`, `GET /repos/{}/issues/{}/timeline`, `GET /repos/{}/pulls/{}`, `GET /repos/{}/pulls/{}/reviews`
- Product Portal, tools: `GET /api/agent/products/{}/environment`
- Product Portal, commands: `GET /api/agent/products/{}/deployments/{}`, `POST /api/agent/products/{}/turns/{}/release`, `PUT /api/agent/tessa-setup`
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

- Product Portal, tools: `GET /api/products/{}/stories`, `POST /api/products/{}/stories/finish`, `POST /api/products/{}/stories/next`, `POST /api/products/{}/stories/next-round`, `POST /api/runs/finish`

## tally

Its tools ask nothing of GitHub, the portal or the factory.

## triage

- Product Portal, tools: `GET /api/small-work`, `GET /api/small-work/{}`, `POST /api/small-work`, `POST /api/small-work/{}/size-check`, `POST /api/small-work/{}/start`
- Declared beyond the tools: `issues: read`
