# Archie turns a PRD into an intent map

This page specifies GA acceptance test step 4 ([ga.md](ga.md)): "Give a PRD to Archie. Archie turns it into an
intent map using the intent map skill." It closes the design half of GA gap 11.

## Intent

A product member gives a PRD to Archie through the Product Portal. Archie, the fleet architect agent running
in the factory, reads the PRD and turns it into an intent map with the intent map skill. The intent map is
an epic map for one cohesive outcome, or an initiative map plus one epic map per epic when the PRD needs two
or more epics that can each ship on their own. The map shows initiatives, epics, phases, slices, merge
points and demos, in Dale's terms. The portal stores Archie's map as a draft map revision the owner can
review, comment on and approve. Approval then waits for the owner to tell Flow to go, as
[flow-handoff.md](flow-handoff.md) specifies.

The portal does not draw the map itself and does not fake Archie's work. It hands the PRD to Archie, records
the run, and records the result honestly, including failures.

## Today

- A product member submits a PRD on the product page, and the portal itself drafts epics and maps from it
  (`portal/src/intake/drafts.ts`, `portal/src/grooming/propose.ts`). The draft is portal code labelled
  "Archie", not the Archie agent running in the factory.
- The PRD must be the structured `prd-v1` header. A plain-language PRD is refused.
- The draft lives in memory only. A portal restart loses it, while map revisions are kept on disk.
- "Send comments to Archie" on a map page also revises the map with portal code labelled "Archie"
  (`portal/src/maps/revise.ts`).
- The installer gives Archie the fleet's `epic-map` skill, not the intent map skill.

## The intent map skill

The intent map skill is `intent-map` in `BeerCanLabs/intent-map` (checked at `09fc35e`, December 20,
2026). The fleet's `skills/epic-map` and `skills/initiative-map` say their authoring source is that repo.
The skill says the agent that picks it up owns the breakdown: it reads the PRD and decides the outcome, the
demonstrations, the slices, the merge points and the phases, and writes them in the map data contract
(`epic-map-v3` for one epic, `initiative-map-v1` plus one `epic-map-v3` per epic for several). The
renderer only draws what the agent wrote.

## Design

### 1. Submitting a PRD starts Archie in the factory

`POST /ui/products/:id/prd` (the product page form) and `POST /api/products/:id/prd` keep their checks:
signed in, and a member of the product team.

When a factory is configured (`PORTAL_FACTORY_URL`), submitting a PRD:

1. Checks the PRD: it is not empty, not over 400,000 characters, and holds nothing that looks like a secret.
   A plain-language PRD is accepted, because the intent map skill reads a PRD, an issue or a conversation.
2. Opens a session with Archie for that member and records an Archie run for it.
3. Asks the factory to start Archie: `POST /api/v1/agents/<archie>/wake`, with the signed-in person's own
   factory authorization, the same way the Flow handoff does. The token stays on the server, tied to the
   portal session, and is never sent to the browser, written to disk, logged or stored on a record.
4. Records the factory's answer on the Archie run and shows the session with Archie.

The portal does not draft a map on this path.

**Which Archie.** `PORTAL_ARCHIE_AGENT_ID` when set; otherwise `<company>-archie`, where `<company>` is
`PORTAL_FLEET_COMPANY`, else the company slug from the factory host, the same rule the installer and the
Flow handoff use. A wrong id is reported plainly as "Archie (`<archie>`) is not installed on the factory."

**Find the installed agent (intent, December 20, 2026).** The portal should start the Archie that the fleet install actually registered, without anyone having to set `PORTAL_ARCHIE_AGENT_ID` or `PORTAL_FLEET_COMPANY`. So when neither is set, before it wakes Archie, the portal reads the factory's agent list (`GET /api/v1/registry/agents`) with the signed-in person's own factory authorization. Reading the list wakes no agent. It picks Archie like this:

- If `<company>-archie` guessed from the factory host is on the list, the portal uses it, as before.
- Otherwise, if exactly one agent on the list has an id ending in `-archie`, the portal uses that agent. This is the case when the install used a company slug that is not the host's first label, for example from `--company`, a local `fleet.json` or the company the factory reports.
- Otherwise, if more than one agent on the list has an id ending in `-archie`, the portal wakes none of them and records plainly that it cannot tell which Archie the fleet installed, naming the candidates and saying to set `PORTAL_ARCHIE_AGENT_ID`.
- If the list cannot be read, is not an agent list, or has no agent ending in `-archie`, the portal uses the id guessed from the host, as before, and the wake reports a missing Archie plainly.

An explicit `PORTAL_ARCHIE_AGENT_ID` or `PORTAL_FLEET_COMPANY` is always used as set, and the list is not read.

**Retired agents are not candidates (intent, December 20, 2026, independent review of #130).** The factory keeps a retired agent on its agent list (`GET /api/v1/registry/agents`) with state `RETIRED_PENDING_PURGE` and `retiredAt` set until it is purged. A retired agent cannot be the Archie the fleet installed, so the portal leaves out every agent the list reports as retired (`retiredAt` set, or state `RETIRED_PENDING_PURGE` or `PURGED`) before it picks. A retired `<company>-archie` guessed from the host does not count as listed. A retired agent ending in `-archie` is not a candidate, so it neither makes the choice ambiguous nor gets woken as the only one.


**Built on this branch (draft [PR #130](https://github.com/BeerCanLabs/bcl-fleet/pull/130)).** The lookup is in `portal/src/setup/installed-agent.ts`, used by the Archie runner (`portal/src/intake/factory-archie.ts`) before a submitted PRD wakes Archie; the Archie run records the id that was woken. Run on December 20, 2026 at 7:07 PM MST: the portal ran as its own process against a local factory fake on `127.0.0.1` whose agents are registered as `acme-*`, with no `PORTAL_*` id or company set, and a person signed in through the fake's factory sign-in. On `main` at `987705a`, saving Pantry List, submitting its PRD and **Tell Flow to go** woke `127-flow`, `127-archie` and `127-flow`, and the fake answered 404 each time ("Flow (127-flow) is not installed on the factory."). On this branch the portal read the agent list three times and woke `acme-flow`, `acme-archie` and `acme-flow`, and the fake answered 202 each time. The product page names the Archie that was woken (`acme-archie`). Not yet run on a deployed factory.


**What Archie is given** (`input`):

- `event`: `{ "type": "prd-submitted", "product": <product id> }`
- `source`: `"product-portal"`
- `submittedBy`: the member's factory actor
- `product`: `{ "id", "name", "kind", "purpose", "repos", "board" }`
- `prd`: the PRD text as submitted
- `skill`: `{ "id": "intent-map", "source": "BeerCanLabs/intent-map", "instructions": <the intent map skill's SKILL.md> }`.
  The instructions travel with the request so Archie has the skill for this run even when the skill is not
  adopted on Archie in the factory.
- `reply`: how to return the map (section 2)
- `message`: a plain sentence saying the member gave Archie this PRD and asking Archie to turn it into an
  intent map with the intent map skill and return the map data in its final reply.

### 2. What Archie returns

Archie's final reply, which the factory stores as the run's `result`, ends with one fenced `json` block
holding the intent map:

```json
{
  "intentMap": {
    "initiative": <initiative-map-v1 JSON, or null when the PRD fits in one epic>,
    "epics": [ <epic-map-v3 JSON>, ... ]
  }
}
```

The portal also accepts the result as an object with that `intentMap` block, or a bare epic map or
initiative map object. When the result is an object with reply text (`reply`, `text`, `output`,
`message`, or `content` parts), the portal reads the block from that text.

### 3. Archie's map becomes a draft map revision

When the session with Archie, the product page or the drafts are read, the portal refreshes an unfinished
Archie run from `GET /api/v1/runs/:id` with the reader's factory authorization. When the run is `DONE`,
the portal reads the intent map from the result and checks it:

- every epic map passes the map design system check (`epic-map-v3`: epic, lanes for slices and merge
  points, phases, demos, edges);
- an initiative map passes the check (`initiative-map-v1`: initiative, tracks, phases, epics, edges), and
  every epic on it points at an epic map that was returned;
- the map holds nothing that looks like a secret.

A valid map is stored as a draft revision for the product, published by Archie, with the factory run id.
Each epic map is stored as a map revision the owner can review at `/ui/products/:id/maps/epic-<n>`,
and the initiative map, when there is one, at `/ui/products/:id/maps/initiative`. The stored maps are
Archie's maps as returned, unchanged. Epics on an initiative map link to their epic maps: when an epic's
`epic_map` names a file that is not one of the stored epic map ids, the portal finds that epic's stored
epic map by Archie's `epic_map` name, by epic number or by position, and links to it when the page is
drawn, without rewriting the stored map. A new map from Archie for an epic map that already has revisions is stored as
the next revision of that map, unless that map is locked by approval; then the portal records that the map
is locked and does not change it. When every map in Archie's intent map is locked, no new draft revision is
published. A session that did not publish a draft shows the product's latest draft marked as an earlier draft
from a previous PRD.

The draft links for a map Archie published in the factory open the review pages (`/ui/products/:id/maps/...`),
where the stored revision, comments and approval are.

Drafts and Archie runs are kept on disk under the portal data folder, so a restart keeps them.

A finished run is stored once, even when several pages read the run at the same moment. An initiative map
has no "Send comments to Archie" button, because sending comments revises an epic map.

The owner reviews, comments and approves the map as today. Approval locks the map and waits for the owner's
**Tell Flow to go**.

When the run is `DONE` but the result holds no intent map, or the map fails the check, the Archie run is
recorded as `failed` with the reason, and no map is published.

### 4. What the portal records

| Factory answer | Recorded state | Shown to the member |
|---|---|---|
| `202`/`200` with a run id, run `QUEUED` | `queued` | Archie is queued in the factory (run `<id>`). |
| `202`/`200` with a run id, other active state | `running` | Archie started in the factory (run `<id>`). |
| run `DONE` with a valid intent map | `succeeded` | Archie finished in the factory (run `<id>`) and published draft revision `<n>`. |
| run `DONE` without a valid intent map | `failed` | Archie's run `<id>` finished without a valid intent map: `<reason>`. |
| run ended `FAILED`, `TIMED_OUT`, `CANCELLED` or `PRE_FLIGHT_MISSING_SECRET` | `failed` | Archie's run `<id>` in the factory ended `<state>`. `<error>` |
| `202`/`200` with no run id | `failed` | The factory accepted the start but returned no run id. |
| `401` | `failed` | Your factory sign-in has expired. Sign in again, then submit the PRD again. |
| `403` | `failed` | The factory refused: you are not allowed to start Archie (`<archie>`). |
| `404` | `failed` | Archie (`<archie>`) is not installed on the factory. |
| `409` | `failed` | Archie (`<archie>`) is paused or isolated on the factory. |
| `402` | `failed` | The factory refused: Archie's budget is exceeded. |
| `412` | `failed` | Archie cannot start: a required secret is not bound on the factory. |
| other error status | `failed` | The factory could not start Archie (HTTP `<status>`). |
| no factory authorization on this session | `failed` | The portal has no factory authorization for you. Sign in with the Agent Factory, then submit the PRD again. |
| factory unreachable or timed out | `failed` | The factory could not be reached, so Archie was not started. Submit the PRD again when it is back. |

A failed start still opens the session with Archie. The session does not say the PRD was handed to Archie; it shows the failure and a way back to the product
page to submit the PRD again. The API answers `202` when Archie was started, and `502` when the start
failed, with the session and the recorded run. A failed run never publishes a map, and never falls back to
the local stand-in.

### 5. Local stand-in

Without a configured factory, the portal keeps drafting the map itself for development and tests. That
stand-in needs the structured `prd-v1` PRD, as before. Its session, draft and revisions say "local
stand-in" so nobody mistakes them for Archie's work in the factory. A deployed portal with a factory never
uses it.

## GA test product

The test product for the GA acceptance test is defined in [ga-test-product/PRD.md](ga-test-product/PRD.md):
Pantry List, a small database-backed website a person can use. It is not built in this repo.
