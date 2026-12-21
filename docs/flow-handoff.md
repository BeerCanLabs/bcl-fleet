# Owner approves the map and tells Flow to go

This page specifies the handoff in GA acceptance test step 5 ([ga.md](ga.md)): "The owner approves the map and
tells Flow to go, the same way a human would." It closes the design half of GA gap 12. Tickets:
BeerCanLabs/bcl-fleet#105 and #29.

## Intent

A human owner approves the intent map, and then tells Flow to go as a separate act, the way they would message
Flow. Flow then runs in the factory and uses Cody, Rev, Thanos and Tessa to build and deploy the product.
Handing work to those agents is Flow's job once it is running. The portal's job is to start Flow with enough
context and to show what happened. The portal does not do Flow's work and does not fake it.

## Today

- Map approval locks the map and calls `takeOverApprovedMap` on `LocalFlowRunner`
  (`portal/src/setup/flow-run.ts`), a stand-in inside the portal process that records "Flow has taken over the
  approved epic map." No factory run starts.
- Portal Save calls `LocalFlowRunner.start`, which onboards the product inside the portal process.
- There is no separate "go" step.

## How the factory starts an agent

Checked in `BeerCanLabs/agent-factory` at `6a19d5c` (December 20, 2026). The fleet does not change the factory.

- `POST /api/v1/agents/:id/wake` starts a run of that agent and delivers `input` to it. It needs the
  `agents.wake` privilege on that agent, which the `operator` role holds. It answers `202` with the run record
  (`runId`, `agentId`, `state`), or `200` with an existing run. A run of a busy agent is queued and still
  answers `202`.
- Refusals: `401` not signed in, `403` the caller may not wake this agent, `404` no such agent (Flow is not
  installed), `409` the agent is paused or isolated, `402` budget exceeded, `412` a required secret is not bound.
- `GET /api/v1/runs/:id` reads a run (`runs.read`). Run states are `QUEUED`, `STARTING`, `WORKING`,
  `BLOCKED_BUDGET_EXCEEDED`, `BLOCKED_FOR_HUMAN`, `BLOCKED_UNHEALTHY`, and the end states `DONE`, `FAILED`,
  `TIMED_OUT`, `CANCELLED` and `PRE_FLIGHT_MISSING_SECRET`. A finished run carries `result` or `error`.
- The fleet installer already wakes agents this way (`installer/src/verify.ts`).
- The fleet's harness contract ([../harness/contract.md](../harness/contract.md)) names `phase-start` as the
  event sent to Flow when "the owner starts a phase". That is the owner's "go".

## Design

### 1. Approval locks the map and waits for the go

`POST /api/products/:id/maps/:mapId/approve` keeps its checks (signed in, team member, decision authority,
current revision) and locks the approved revision. It does **not** start Flow. The lock records Flow as
waiting: state `queued`, progress "The map is approved and locked. Tell Flow to go to start Flow."

### 2. The owner's go

After the lock, the map page shows a **Tell Flow to go** button to a team member whose role holds decision
authority under the product's approval rule (the same people who may approve the map). Pressing it is the
owner's go, a structured action with no free text to interpret.

`POST /api/products/:id/maps/:mapId/go` (the button's form posts here). Only `POST` is the go. Any other
method, such as a `GET` from a pasted or linked address, starts nothing and answers `405`.

- `401` when not signed in; `404` when the caller is not on the product team; `403` when the caller's role
  does not hold decision authority; `409` when the map is not locked (not approved yet).
- When Flow was already started for this locked map and did not fail, it starts nothing new and returns the
  recorded run. A go after a failed start tries again.
- Two goes for the same locked map that arrive together (a double click, or two tabs) start Flow once. The
  second waits for the first and then returns the run the first recorded.
- Otherwise it asks the factory to start Flow (section 3) and records the result on the lock and on the
  product (`flowRun`), so the product shows Flow's run id, progress and result.

### 3. Starting Flow in the factory

When a factory is configured (`PORTAL_FACTORY_URL`), the default Flow runner is the factory runner, for both
Save and go. The local stand-in is used only when no factory is configured (development and tests), and a
deployed portal with a factory never falls back to it.

The factory runner calls `POST /api/v1/agents/<flow>/wake` on the factory API.

- **Which Flow.** `PORTAL_FLOW_AGENT_ID` when set; otherwise `<company>-flow`, where `<company>` is
  `PORTAL_FLEET_COMPANY`, else the company slug from the factory host, the same rule the installer uses
  ([it/install-path.md](it/install-path.md)). The installer can also take the company slug from a local
  `fleet.json` or from the company the factory reports, so when the installed slug is not the host's first
  label (for example `factory-dashboard.dalesackrider.com`), the deployment sets `PORTAL_FLOW_AGENT_ID` or
  `PORTAL_FLEET_COMPANY`. A wrong id is reported plainly as "Flow (`<flow>`) is not installed on the factory."

**Find the installed agent (intent, December 20, 2026).** The portal should start the Flow that the fleet install actually registered, without anyone having to set `PORTAL_FLOW_AGENT_ID` or `PORTAL_FLEET_COMPANY`. So when neither is set, before it wakes Flow, the portal reads the factory's agent list (`GET /api/v1/registry/agents`) with the signed-in person's own factory authorization. Reading the list wakes no agent. It picks Flow like this:

- If `<company>-flow` guessed from the factory host is on the list, the portal uses it, as before.
- Otherwise, if exactly one agent on the list has an id ending in `-flow`, the portal uses that agent. This is the case when the install used a company slug that is not the host's first label, for example from `--company`, a local `fleet.json` or the company the factory reports.
- Otherwise, if more than one agent on the list has an id ending in `-flow`, the portal wakes none of them and records plainly that it cannot tell which Flow the fleet installed, naming the candidates and saying to set `PORTAL_FLOW_AGENT_ID`.
- If the list cannot be read, is not an agent list, or has no agent ending in `-flow`, the portal uses the id guessed from the host, as before, and the wake reports a missing Flow plainly.

An explicit `PORTAL_FLOW_AGENT_ID` or `PORTAL_FLEET_COMPANY` is always used as set, and the list is not read.

**Retired agents are not candidates (intent, December 20, 2026, independent review of #130).** The factory keeps a retired agent on its agent list (`GET /api/v1/registry/agents`) with state `RETIRED_PENDING_PURGE` and `retiredAt` set until it is purged. A retired agent cannot be the Flow the fleet installed, so the portal leaves out every agent the list reports as retired (`retiredAt` set, or state `RETIRED_PENDING_PURGE` or `PURGED`) before it picks. A retired `<company>-flow` guessed from the host does not count as listed. A retired agent ending in `-flow` is not a candidate, so it neither makes the choice ambiguous nor gets woken as the only one.


**Built on this branch (draft [PR #130](https://github.com/BeerCanLabs/bcl-fleet/pull/130)).** The lookup is in `portal/src/setup/installed-agent.ts`, used by the Flow runner (`portal/src/setup/factory-flow.ts`) before Save and the owner's go wake Flow. Run on December 20, 2026 at 7:07 PM MST: the portal ran as its own process against a local factory fake on `127.0.0.1` whose agents are registered as `acme-*`, with no `PORTAL_*` id or company set, and a person signed in through the fake's factory sign-in. On `main` at `987705a`, saving Pantry List, submitting its PRD and **Tell Flow to go** woke `127-flow`, `127-archie` and `127-flow`, and the fake answered 404 each time ("Flow (127-flow) is not installed on the factory."). On this branch the portal read the agent list three times and woke `acme-flow`, `acme-archie` and `acme-flow`, and the fake answered 202 each time. The product page names the Archie that was woken (`acme-archie`). Not yet run on a deployed factory.

- **Identity.** The signed-in person's own factory authorization, as #29 requires. Sign-in keeps the factory
  access token and refresh token from the code exchange on the server, tied to the portal session. They are
  never sent to the browser, never written to disk, never logged and never stored on a product, lock or run
  record. No new secret goes into the portal. Access tokens last 10 minutes, so the portal refreshes an
  expired one with the refresh token. Signing out forgets them.
- **Context for a go** (`input`):
  - `event`: `{ "type": "phase-start", "repo": <product repo>, "product": <product id> }`
  - `source`: `"product-portal"`
  - `go`: `{ "by": <owner's factory actor>, "at": <time> }`
  - `product`: `{ "id", "name", "kind", "purpose", "repos", "board" }`
  - `map`: `{ "id", "revision", "approvedBy", "role", "lockedAt", "data": <the approved map revision> }`
  - `message`: a plain sentence telling Flow the owner approved the map and said go, and asking it to build
    and deploy the product with Cody, Rev, Thanos and Tessa.
- **Context for Save** (`input`): `event` `{ "type": "product-saved", "product": <product id> }`, `source`,
  `savedBy`, the same `product` block plus the team's tech lead and product manager, and a plain message
  asking Flow to onboard the product. For a brand-new product, Flow creates the repo and board; the portal
  does not. For a brand-new product, the Save context also carries `fleetConfiguration`: the fleet
  configuration saved in guided setup (GitHub organization, repo naming rule, visibility, template, base
  branch, required checks, board naming rule, columns, board to copy and backlog tool), the same settings
  the local stand-in uses, so the saved configuration drives Flow's onboarding in the factory too.

### 4. What the portal records

| Factory answer | Recorded state | Shown to the owner |
|---|---|---|
| `202`/`200` with a run id, run `QUEUED` | `queued` | Flow is queued in the factory (run `<id>`). |
| `202`/`200` with a run id, other active state | `running` | Flow started in the factory (run `<id>`). |
| `202`/`200` with no run id | `failed` | The factory accepted the start but returned no run id. |
| `401` | `failed` | Your factory sign-in has expired. Sign in again, then tell Flow to go. |
| `403` | `failed` | The factory refused: you are not allowed to start Flow (`<flow>`). |
| `404` | `failed` | Flow (`<flow>`) is not installed on the factory. |
| `409` | `failed` | Flow (`<flow>`) is paused or isolated on the factory. |
| `402` | `failed` | The factory refused: Flow's budget is exceeded. |
| `412` | `failed` | Flow cannot start: a required secret is not bound on the factory. |
| other error status | `failed` | The factory could not start Flow (HTTP `<status>`). |
| no factory authorization on this session | `failed` | The portal has no factory authorization for you. Sign in with the Agent Factory, then tell Flow to go. |
| factory unreachable or timed out | `failed` | The factory could not be reached, so Flow was not started. Tell Flow to go again when it is back. |

A failure never undoes the approval: the map stays locked and the owner can tell Flow to go again.

When the product or the locked map is read, the portal refreshes a recorded factory run from
`GET /api/v1/runs/:id` with the reader's factory authorization: end state `DONE` becomes `succeeded`, the
other end states become `failed` with the run's error, `QUEUED` stays `queued`, and the other states are
`running`. If the refresh fails, the last recorded state is shown.

### 5. Local stand-in

The map page says what approval does in the new terms: "Approval locks that revision. Then a team member
whose role holds decision authority tells Flow to go." The same wording is used on the maps list and in the
portal README.

Without a configured factory, the local stand-in (`LocalFlowRunner`) handles Save and go for development and
tests. Its records say "local stand-in" so nobody mistakes them for a factory run.
