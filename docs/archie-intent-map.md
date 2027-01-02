# Archie turns a PRD into an intent map

This page specifies GA acceptance test step 4 ([ga.md](ga.md)): "Give a PRD to Archie. Archie turns it into an
intent map using the intent map skill." It closes the design half of GA gap 11.

## Intent

A product member gives a PRD to Archie through the Product Portal. Archie, the fleet architect agent running
in the factory, reads the PRD and turns it into an intent map with the intent map skill. The intent map is
an epic map for one cohesive outcome, or an initiative map plus one epic map per epic when the PRD needs two
or more epics that can each ship on their own. The map shows initiatives, epics, phases, slices, merge
points and demos, in Dale's terms. The portal stores Archie's map as a draft map revision the owner can
review, comment on and approve. Approval then waits for the owner to tell Flo to go, as
[flow-handoff.md](flow-handoff.md) specifies.

The portal does not draw the map itself and does not fake Archie's work. It hands the PRD to Archie, records
the run, and records the result honestly, including failures.

## Today

- A product member submits a PRD on the product page, and the portal itself drafts epics and maps from it
  (`portal/src/intake/drafts.ts`, `portal/src/grooming/propose.ts`). The draft is portal code labelled
  "Archie", not the Archie agent running in the factory.
- The PRD must be the structured `prd-v1` header. A plain-language PRD is refused.
- The draft lives in memory only. A portal restart loses it, while map revisions are kept on disk.
- "Send comments to Archie" on a map page revises the map with portal code labelled "Archie"
  (`portal/src/maps/revise.ts`). Section 6 says how Archie in the factory revises it instead.
- On `main` before this change, the installer gave Archie the fleet's `epic-map` skill, not the intent map skill.
  This change gives Archie `intent-map` ([install-path.md](it/install-path.md), "Archie and the intent map skill").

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
   A PRD can also be a file: .docx, .pptx, .pdf, .md or .txt, up to 10 MB. Its text is read first, with headings, lists,
   tables, slide titles and speaker notes, and goes the same way as pasted text. Archie gets the text that is stored, and
   the page shows it. Pictures, charts and scanned pages are not read, and the page says so. A file that cannot be read
   whole is refused with the reason, and nothing is sent. The file is not kept.
2. Opens a session with Archie for that member and records an Archie run for it.
3. Asks the factory to start Archie: `POST /api/v1/agents/<archie>/wake`, with the signed-in person's own
   factory authorization, the same way the Flo handoff does. The token stays on the server, tied to the
   portal session, and is never sent to the browser, written to disk, logged or stored on a record.
4. Records the factory's answer on the Archie run and shows the session with Archie.

The portal does not draft a map on this path.

**Which Archie.** `PORTAL_ARCHIE_AGENT_ID` when set; otherwise `<company>-archie`, where `<company>` is
`PORTAL_FLEET_COMPANY`, else the company slug from the factory host, the same rule the installer and the
Flo handoff use. A wrong id is reported plainly as "Archie (`<archie>`) is not installed on the factory."

**Find the installed agent (intent, December 20, 2026).** The portal should start the Archie that the fleet install actually registered, without anyone having to set `PORTAL_ARCHIE_AGENT_ID` or `PORTAL_FLEET_COMPANY`. So when neither is set, before it wakes Archie, the portal reads the factory's agent list (`GET /api/v1/registry/agents`) with the signed-in person's own factory authorization. Reading the list wakes no agent. It picks Archie like this:

- If `<company>-archie` guessed from the factory host is on the list, the portal uses it, as before.
- Otherwise, if exactly one agent on the list has an id ending in `-archie`, the portal uses that agent. This is the case when the install used a company slug that is not the host's first label, for example from `--company`, a local `fleet.json` or the company the factory reports.
- Otherwise, if more than one agent on the list has an id ending in `-archie`, the portal wakes none of them and records plainly that it cannot tell which Archie the fleet installed, naming the candidates and saying to set `PORTAL_ARCHIE_AGENT_ID`.
- If the list cannot be read, is not an agent list, or has no agent ending in `-archie`, the portal uses the id guessed from the host, as before, and the wake reports a missing Archie plainly.

An explicit `PORTAL_ARCHIE_AGENT_ID` or `PORTAL_FLEET_COMPANY` is always used as set, and the list is not read.

**Retired agents are not candidates (intent, December 20, 2026, independent review of #130).** The factory keeps a retired agent on its agent list (`GET /api/v1/registry/agents`) with state `RETIRED_PENDING_PURGE` and `retiredAt` set until it is purged. A retired agent cannot be the Archie the fleet installed, so the portal leaves out every agent the list reports as retired (`retiredAt` set, or state `RETIRED_PENDING_PURGE` or `PURGED`) before it picks. A retired `<company>-archie` guessed from the host does not count as listed. A retired agent ending in `-archie` is not a candidate, so it neither makes the choice ambiguous nor gets woken as the only one.


**On `main` since [PR #130](https://github.com/BeerCanLabs/bcl-fleet/pull/130).** The lookup is in `portal/src/setup/installed-agent.ts`, used by the Archie runner (`portal/src/intake/factory-archie.ts`) before a submitted PRD wakes Archie; the Archie run records the id that was woken. Run on December 20, 2026 at 7:07 PM MST: the portal ran as its own process against a local factory fake on `127.0.0.1` whose agents are registered as `acme-*`, with no `PORTAL_*` id or company set, and a person signed in through the fake's factory sign-in. On `main` at `987705a`, saving Pantry List, submitting its PRD and **Tell Flo to go** woke `127-flow`, `127-archie` and `127-flow`, and the fake answered 404 each time ("Flo (127-flow) is not installed on the factory."). On #130 the portal read the agent list three times and woke `acme-flow`, `acme-archie` and `acme-flow`, and the fake answered 202 each time. The product page names the Archie that was woken (`acme-archie`). Not yet run on a deployed factory.


**What Archie is given** (in `input.message`, see [flow-handoff.md](flow-handoff.md#what-the-agent-reads)):

- `event`: `{ "type": "prd-submitted", "product": <product id> }`
- `source`: `"product-portal"`
- `submittedBy`: the member's factory actor
- `product`: `{ "id", "name", "kind", "purpose", "repos", "board" }`
- `prd`: the PRD text as submitted
- `startKey`: the key of this start ([flow-handoff.md](flow-handoff.md), section 6)
- `skill`: `{ "id": "intent-map", "source": "BeerCanLabs/intent-map", "installed": true, "version": <the version he adopted, when the factory says it> }`.
  The skill's text is never sent: Archie uses the one installed on him (section 10).
- `again`: only when the portal has him do it again by itself (section 12): `{ "try": 2, "of": 3, "wrong": <what was wrong with his last answer, such as the
  validator's message> }`. `message` says the same in a sentence.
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

- every epic map and the initiative map, when there is one, pass the same rules as the intent map skill's own
  validator (section 9);
- every returned epic map is linked from the initiative map;
- the map holds nothing that looks like a secret.

A valid map is stored as a draft revision for the product, published by Archie, with the factory run id.
Each epic map is stored as a map revision the owner can review at `/ui/products/:id/maps/epic-<n>`,
and the initiative map, when there is one, at `/ui/products/:id/maps/initiative`. The stored maps are
Archie's maps as returned, unchanged. Which epic map each epic of an initiative map links to is settled when Archie
answers and kept with the draft ("A product's next maps" below). A new map from Archie for an epic map that already has revisions is stored as
the next revision of that map, unless that map is locked by approval; then the portal does not change it, and keeps a map that
says something else beside it ("A product's next maps" below). When every map in Archie's intent map is locked, no new draft revision is
published. A session that did not publish a draft shows the product's latest draft marked as an earlier draft
from a previous PRD.

The draft links for a map Archie published in the factory open the review pages (`/ui/products/:id/maps/...`),
where the stored revision, comments and approval are.

Drafts and Archie runs are kept on disk under the portal data folder, so a restart keeps them.

A finished run is stored once, even when several pages read the run at the same moment. An initiative map
has no "Send comments to Archie" button, because sending comments revises an epic map.

The owner reviews, comments and approves the map as today. Approval locks the map and waits for the owner's
**Tell Flo to go**, which is given once.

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
| `408`, `502` or `504`, or no answer after the start was sent | `unknown` | The factory did not confirm the start in time, so the portal cannot tell whether Archie started ([flow-handoff.md](flow-handoff.md), section 6). |
| other error status | `failed` | The factory could not start Archie (HTTP `<status>`). |
| no factory authorization on this session | `failed` | The portal has no factory authorization for you. Sign in with the Agent Factory, then submit the PRD again. |
| the factory could not be connected to | `failed` | The factory could not be reached, so Archie was not started. Submit the PRD again when it is back. |

An unfinished run is also checked while nobody has a page open, and can become `stuck` or `lost`
([flow-handoff.md](flow-handoff.md), section 7).

A failed start still opens the session with Archie. The session does not say the PRD was handed to Archie; it shows the failure and a way back to the product
page to submit the PRD again. The API answers `202` when Archie was started, and `409` or `503` when the start
failed ([calls.md](calls.md), "When a call did not work"), with the session and the recorded run. A failed run never publishes a map, and never falls back to
the local stand-in.

### 5. Local stand-in

Without a configured factory, the portal keeps drafting the map itself for development and tests. That
stand-in needs the structured `prd-v1` PRD, as before. Its session, draft and revisions say "local
stand-in" so nobody mistakes them for Archie's work in the factory. A deployed portal with a factory never
uses it.

## GA test product

The test product for the GA acceptance test is defined in [ga-test-product/PRD.md](ga-test-product/PRD.md):
Pantry List, a small database-backed website a person can use. It is not built in this repo.

### A product's next maps

A map is made before its epic has an issue, so Archie leaves `epic.number` out until there is one, and gives every epic an
`epic.id` that says what it is about. The id says which epic a map is of. The portal keeps each map under a number:

1. the one the same epic had before, by its id, while its map is on the product's list, or by its issue, unless that map is
   approved and the new one says something else;
2. else the epic's own number, unless a map of another epic has it;
3. else the first number that was never used.

An approved map is never changed or dropped. It stays on the product's list, as it was approved, whatever later PRDs bring.
When Archie draws the same epic again and the map says something else, the new map is kept beside the approved one, and the list
and its page call it a proposed change to that map. The team comments on it and approves it like any other map. Then the new
one counts, and stories of demos that are the same go on there ([map-progress.md](map-progress.md#when-a-changed-map-is-approved)). A map that says the same as the last approved one of its epic is not kept twice: its version, its approval and the number of the epic's
issue do not count.
Maps nobody approved make way for new ones and stay in the draft history. Which epic map each epic of an initiative map means
is settled when Archie answers, by the names he used, and kept with the draft.

## 6. Sending comments to Archie revises the map with Archie

**Intent.** The team reviews Archie's draft map and leaves comments on its epics, slices, demos and
dependencies. "Send comments to Archie" hands those comments to Archie, and Archie revises the map with the
intent map skill, whose revision loop (step 6 of the skill) patches only what the feedback changes, keeps every
untouched slice, demo and id, and bumps the map's `version`. The portal stores Archie's revised map as the next
revision for the team to review. The portal does not revise the map itself and does not label its own edits as
Archie's work.

**Today on `main`.** `POST /api/products/:id/maps/:mapId/send-to-archie` calls `reviseEpicMapFromComments`
(`portal/src/maps/revise.ts`), which writes each comment's text into the map as "Team asked: ...", and stores
the result as the next revision with `publishedBy: "archie"`, whether or not a factory is configured. Archie in
the factory is never asked.

**When a factory is configured** (`PORTAL_FACTORY_URL`), sending comments to Archie:

1. Keeps the checks the route has today: signed in; an epic map of this product (an initiative map has no
   send button); the sender is on the product team; the map is not locked by approval; at least one comment on
   the current revision has not been sent yet. It refuses these the way it does today.
2. Refuses a second send while an earlier revision request for the same map is queued or running in the
   factory (409), so one set of comments starts Archie once.
   While that request is queued or running, a new comment on the map from a product-team member is refused
   the same way (409), so no comment is left behind on the revision the comments were sent from. Someone who
   is not on the product team is refused as before (404) and does not learn that a revision is in progress.
3. Starts Archie in the factory: `POST /api/v1/agents/<archie>/wake`, with the signed-in person's own factory
   authorization, the same Archie the submitted PRD starts ("Which Archie" and "Find the installed agent"
   above). The token stays on the server and is never sent to the browser, written to disk, logged or stored on
   a record.
4. Records the revision request (who sent it, the map, the revision the comments were on, the comment ids, the
   factory run id and state) on disk under the portal data folder, so a restart keeps it.
5. Answers `202` when Archie was started, with the recorded request, and `409` or `503` when the start failed. The map
   page opens again and shows the state of the latest revision request for that map.

The portal does not change the map on this path, and the comments are not marked sent until Archie has
published the revised map.

**What Archie is given** (in `input.message`, see [flow-handoff.md](flow-handoff.md#what-the-agent-reads)):

- `event`: `{ "type": "map-comments-sent", "product": <product id>, "map": <map id>, "revision": <current revision> }`
- `source`: `"product-portal"`
- `submittedBy`: the member's factory actor
- `product`: `{ "id", "name", "kind", "purpose", "repos", "board" }`
- `map`: `{ "id": <map id>, "revision": <current revision>, "data": <the current stored epic map> }`
- `comments`: the unsent comments on the current revision, each `{ "author", "target": { "kind", "id" }, "text" }`
- `skill`: `{ "id": "intent-map", "source": "BeerCanLabs/intent-map", "instructions": <the intent map skill's SKILL.md> }`
- `message`: a plain sentence saying that the team sent comments on this epic map. How to revise it, and how the answer ends, is in
  Archie's rules ([process/portal-wakes.md](../process/portal-wakes.md)).

**Archie's revised map becomes the next revision.** When a team member opens the map page, or reads the
product's maps, the portal refreshes an unfinished revision request from `GET /api/v1/runs/:id` with the
reader's factory authorization. When the run is `DONE`, the portal reads the intent map from the result the
way section 3 does and checks it. It then picks the revised map for this map id: the returned epic map with the stored
map's epic id. When none has it, it takes the one whose epic number is the map id's number (`epic-<n>`), unless that number is
only the portal's because the stored map has none; else the only returned epic map, when the reply has no initiative map and
that map does not name a different epic. It names a different epic when its epic number differs from the map id's number, or,
when it has no epic number, when its epic id differs from the stored map's. A map of a different epic is not stored. When the
map cannot be identified either way (no epic number and no epic id to compare), the only returned
epic map is taken as this epic's revision. The revised
map is stored unchanged as the next revision of that map, published by Archie, with a summary that names the
factory run. The comments that were sent are marked sent. A finished run is stored once, even when several
pages read it at the same moment.

No revision is published, and the comments stay unsent so the team can send them again, when:

- the run ended `FAILED`, `TIMED_OUT`, `CANCELLED` or `PRE_FLIGHT_MISSING_SECRET`;
- the run is `DONE` but holds no valid intent map, or no epic map for this map (including a reply whose only
  epic map names a different epic);
- the factory says the run does not exist (404) when the portal reads it: the request is recorded as failed,
  so the map is not left waiting and the comments can be sent again;
- the factory refuses to show the run (403) to the team member who reads it: the request is recorded as
  failed, so the map is not left waiting and the comments can be sent again. If the factory cannot be reached,
  the request stays pending and is read again the next time the map page or the revisions are read;
- the map was locked by approval, or a newer revision was stored, while Archie was working: the request is
  recorded as not applied, and the newer or approved revision is unchanged.

A failed start is recorded the same way as a failed PRD start (section 4), with "send the comments again"
in place of "submit the PRD again".

**Without a configured factory**, the portal keeps revising the map itself from the comments, for development
and tests, and labels that revision a local stand-in, so nobody mistakes it for Archie's work in the factory.

**Built on `main` since [PR #133](https://github.com/BeerCanLabs/bcl-fleet/pull/133)** (merged December 20, 2026, 8:29 PM MST). The revision
requests are kept in `portal/src/intake/archie-revisions.ts` (`archie-revisions.json` in the portal data
folder). The Archie runner (`portal/src/intake/factory-archie.ts`) starts Archie for comments the same way it
does for a PRD, including finding the installed Archie. The send route, the refresh and the panel
(`portal/src/maps/revision-panel.ts`) are in `portal/src/server.ts`. `GET /api/products/:id/maps/:mapId/revisions`
also refreshes an unfinished request and returns the latest one as `archieRevision`.

Run on December 20, 2026 at 8:08 PM MST: the portal ran as its own process pointed at a local factory fake on
`127.0.0.1` whose agents are registered as `acme-*`, and `user:pat.po` signed in through the fake's factory
sign-in. Pantry List was registered, its PRD was submitted, and the fake Archie finished with one epic map
(`epic-18`). A comment on a demo was added and "Send comments to Archie" was posted.

- On `main` at `61e3c44`, the send answered 201 with revision 2, the fake logged no wake, and the map showed
  "Team asked: Show the pantry count on this demo."
- With #133, the send answered 202, the fake logged a wake of `acme-archie` with event
  `map-comments-sent` and the comment, and the map stayed at revision 1 of 1 with the panel saying Archie is
  revising it. A second send was refused (409). When the fake Archie finished with a revised epic map, opening
  the map stored it as revision 2 of 2, published by Archie, showing Archie's text and not "Team asked", and
  the comment was marked sent.

Not yet run against Archie on a deployed factory.

## 7. Archie gets the intent map skill, and the latest one (intent, December 21, 2026)

- The install gives Archie `intent-map` from `BeerCanLabs/intent-map`, not the fleet's `epic-map`
  ([install-path.md](it/install-path.md), "Archie and the intent map skill").
- Archie uses the skill installed on him. The portal sends none of its text (section 10).
- The running portal checks the latest `BeerCanLabs/intent-map` `main` at start and every
  `PORTAL_INTENT_MAP_CHECK_MINUTES` (default 5), only to say when Archie's version is older.
- A PRD or map over the 200,000 characters an agent is given is not sent, and the Archie run says so.
- The Archie run records the intent map version and commit he had, as the factory says them.

## 8. Syncing the intent map also updates the published fleet definition (intent, December 21, 2026)

The review of [PR #172](https://github.com/BeerCanLabs/bcl-fleet/pull/172) left this open.

**Intent.**

- When `node scripts/sync-intent-map.mjs` moves `skills/intent-map` to a newer `BeerCanLabs/intent-map` commit, it
  updates every place the fleet names the intent map version and commit: `skills/intent-map/SOURCE.md`,
  `installer/src/definition.ts` and the factory manifest `factory/intent-map/skill.yaml`, and also the published
  fleet definition `installer/artifacts/fleet-definition-0.1.0.json`. A fresh install reads that published file
  first (`installer/src/command.ts`, `resolveDefinitionAsSaved`), so it must list the same intent map version for
  Archie as the builder (`buildDefinition`).
- The published file is rewritten from the builder, keeping the `bclFleetCommit` it already records, so
  `installer/test/definition.test.ts` ("published artifact matches the builder for version 0.1.0") still passes
  after a sync.
- When the vendored copy is already the latest but the published definition, `installer/src/definition.ts` or the
  factory manifest names a different intent map version (or, for the latter two, a different commit), a sync
  without `--check` brings them back in line.
- `node scripts/sync-intent-map.mjs --check` also checks that the published definition, `installer/src/definition.ts`
  and the factory manifest agree with the vendored skill's version and commit. It exits 3 and names each file that
  disagrees, even when the vendored copy is the latest `main`.

**Before, on `main` at `929989c`, December 21, 2026.** A copy of `main` was synced with
`node scripts/sync-intent-map.mjs --source <folder>` from a local clone of the vendored skill whose `main` had one
newer commit that changes `adapters/github-issues/skill.yaml` from `version: 3.0.0` to `version: 3.1.0`.

- The sync updated `skills/intent-map/SOURCE.md`, `installer/src/definition.ts`
  (`INTENT_MAP_SKILL` version `3.1.0`) and `factory/intent-map/skill.yaml` (`version: 3.1.0`).
- `installer/artifacts/fleet-definition-0.1.0.json` still listed `intent-map` `3.0.0` for Archie, so a fresh
  install reading it would ask the factory for `3.0.0`.
- `buildDefinition` then built Archie with `intent-map` `3.1.0` while the published file had `3.0.0`, and
  `installer/test/definition.test.ts` failed.
- `--check` after that sync printed "skills/intent-map is up to date." and exited 0, although the published
  definition disagreed.


**Built on this branch, December 21, 2026.** Code commit `f5d6c5d`, 7:52 PM MST.

- `scripts/sync-intent-map.mjs` records the intent map version and commit in `installer/src/definition.ts` and
  `factory/intent-map/skill.yaml`, then rewrites `installer/artifacts/fleet-definition-0.1.0.json` from
  `buildDefinition`, keeping the `bclFleetCommit` the file records. It rewrites the file only when the content
  changes, so a newer intent map with the same version leaves it as it was.
- When the vendored copy is already the latest but the published definition, `installer/src/definition.ts` or the
  factory manifest disagrees, a sync without `--check` brings them back in line.
- `--check` exits 3 and names each file that disagrees with the vendored skill's version (and, for
  `installer/src/definition.ts` and the factory manifest, its commit).

On this branch at `f5d6c5d`, run the same way as the before above, on December 21, 2026 at about 8:01 PM MST, with a
local clone of the vendored skill whose `main` had one newer commit setting `version: 3.1.0`:

- The sync updated `skills/intent-map/SOURCE.md`, `installer/src/definition.ts` (`INTENT_MAP_SKILL` version `3.1.0`),
  `factory/intent-map/skill.yaml` (`version: 3.1.0`) and `installer/artifacts/fleet-definition-0.1.0.json`, which now
  lists `intent-map` `3.1.0` for Archie and keeps `bclFleetCommit` `25a579a`. On `main` at `929989c` the published
  file stayed at `3.0.0`.
- `buildDefinition` and the published definition both list `intent-map` `3.1.0` for Archie and are equal, and
  `installer/test/definition.test.ts` passed 2 of 2, where on `main` the two disagreed and it failed 1 of 2.
- `--check` after the sync printed "skills/intent-map is up to date." and exited 0.
- With the published definition set back to `3.0.0` after that sync (the state `main` leaves), `--check` printed
  "installer/artifacts/fleet-definition-0.1.0.json lists intent-map 3.0.0 for Archie, but the vendored skill is
  intent-map 3.1.0" and exited 3, and a sync without `--check` set the published definition back to `3.1.0`, after
  which `--check` exited 0 and `definition.test.ts` passed 2 of 2. On `main`, `--check` in that state printed
  "skills/intent-map is up to date." and exited 0, a sync left the published definition at `3.0.0`, and
  `definition.test.ts` failed 1 of 2.

The installer tests add 6 cases (`installer/test/sync-intent-map-definition.test.ts`), each syncing a copy of the
repository from a local fake upstream. Run on `main` at `929989c`, 4 of the 6 failed: syncing to a newer intent map
at `3.1.0` left the published definition at `3.0.0`; `--check` did not detect a published definition that disagrees;
`--check` did not detect the published definition left behind after a sync, and a sync did not repair it; and
`--check` did not detect the factory manifest naming another intent map commit. The other 2 check behavior that is
unchanged: the committed published definition matches the builder, and a newer intent map with the same version
leaves the published definition as it was. On this branch all 6 passed.

On this branch at `f5d6c5d`, run one suite after another after `npm ci`, as uid 1000, on December 21, 2026 from
7:56 PM to 8:00 PM MST: the installer suite passed 150 of 150, portal 748 of 748, fleet 73 of 73, Thanos 31 of 31 and
QA 30 of 30, and the installer, portal and QA typechecks passed.

## 9. One set of map rules (intent, December 27, 2026)

**Intent.** A map the intent map skill's validator refuses is refused by the portal too, for the same reasons, and
every shipped example and every stored map keeps working.

- `checkMap` (`packages/map-design-system/src/validate.ts`) applies every rule of
  `skills/intent-map/core/validate.py`: field names, types and lengths from the skill's own schema files, unique ids,
  no dependency cycle, phases and demo numbers that follow the dependencies, merge spans, and whether each action is
  System or User-facing (`SYSTEM`, `USER_FACING`; earlier maps say `DETERMINISTIC`, `INTERACTIVE`). The portal uses it for the maps Archie returns, and `sdlc-map validate`,
  `build` and `upgrade` use it for map files.
- `validateMap` in the same file checks only what drawing a map needs. The portal uses it to open maps that are
  already stored, so a map stored under earlier rules still opens. The map page checks a stored map with `checkMap(map, { stored: true })`:
  rules newer than the map, such as a story no demo covers, are warnings there, so an earlier map keeps the skill's page. The local stand-in's drafts use it too.
- Titles (skill v0.11.0, `src/titles.ts`): a new epic map with `"handoff": "v1"` is refused when `epic.title` has more than 50 characters or
  7 words, or holds a version, a ticket number or ID, or a date. In any other map, and in an initiative map, that is a warning. What the skill
  only advises (a verb first, sentence case, no list, not too few words) its own tool says to Archie; `checkMap` does not repeat it.
- A map with an earlier title that is stored or approved opens, stays approved, and passes the Ready check and Flo's steps. Its page does not say
  the title rule against it, and Archie may give an approved one back unchanged. A map he revises has to meet the rule, so its title may change then.
- The YAML check (`portal/src/epicmap/validate.ts`) keeps its own messages ([process/epic-map.md](../process/epic-map.md)),
  uses the same dependency walk, and then applies `checkMap`.
- `packages/map-design-system/conformance/cases.json` holds the valid and invalid sample maps.
  `portal/test/map-conformance.test.ts` runs them through all of these and the Python validator. Add a sample there
  when a rule changes.

**One rule differs, on purpose.** The skill refuses a slice that waits for another slice. `process/epic-map.md` allows
dependent slices, and six of the shipped example maps (nine files) have them. So the portal and `sdlc-map` report that as a warning and
accept the map; `checkMap(map, { sliceIndependence: 'error' })` refuses it. Making it an error everywhere is the
owner's decision, and needs those examples and `process/epic-map.md` to change first.

**The length of an epic title.** Since intent map v0.14.0 the skill's own validator refuses an epic title over 140 characters in every map,
as the portal and `sdlc-map` already did: `checkMap` refuses an epic title over 140 characters in every map.

**The vendored skill is upstream, unchanged.** `skills/intent-map` is `BeerCanLabs/intent-map` at tag v0.14.0 (`33b4683`), byte for byte
(`skills/intent-map/SOURCE.md`). The fleet used to change six things in its copy with `factory/intent-map/local-changes.patch`. Upstream now has
all of them, so the patch is deleted, and the sync and the factory package no longer apply any change of the fleet's own:

- `schemas/epic-map-v3.schema.json` (and the new `epic-map-v4.schema.json`): `intervention` is any text and `observable` has no fixed length.
- `render/html.py`: no backslash inside an f-string's braces, so it runs on Python before 3.12.
- `core/schema_check.py`, called by `check_map` in `core/validate.py`: a map is checked against the skill's schema files, every length limit included.
- `render/html.py`: in the map data in the page every `<` is escaped, so no text in a map can end the script it stands in.
- `render/layout.py`: text wrapping takes time in proportion to the text, and gives the same lines as before.
- `core/derive.py`: phases are worked out without recursion, so a chain of any length works.

`scripts/sync-intent-map.mjs` takes `--tag <name>` (for example `--tag v0.14.0`) as well as `--commit <sha>`, and `--check` compares with the same.

**epic-map-v4.** Since skill v0.13.0 a map can be `epic-map-v4`, with an `output` on each demo, optional `test_cases`, and an optional `output_home`.
`checkMap` checks a v4 map against `schemas/epic-map-v4.schema.json`, and the portal draws progress on v4 maps as on v3 maps. The skill writes new epic maps as v4, so the places that read an approved map treat v4 as they treat v3:
the Ready check and the epic gate (`isIntentMap`), the epic's approval tie, and Flo's and Archie's map readers
(`skills/flow-ops/epic_maps.py`, `skills/plan-ops/epic_maps.py`). Since v0.14.0 every page
the skill draws ends with a footer naming the skill version ("Rendered with Intent Map v0.14.0"). The portal keeps the skill's page unchanged, footer included.

## 10. Archie uses his installed skill, and each commit has its own version (intent, December 31, 2026)

**No skill text in a message.** Earlier the portal sent `SKILL.md` and its references when it could not prove that Archie had the latest.
A company's check of what people send to a model can stop such a message, because instructions in it read like an attack; the same
instructions in an installed skill are where they belong. So Archie always uses the installed skill.

- `intent-map` is adopted on Archie: he starts, whatever its version.
- A newer one exists: he still starts. The product page and the map's comments panel say which version he had, which is the newest, and that
  `factory fleet upgrade` installs it. The same when the factory does not say his version, or the newest could not be looked up.
- The factory lists his skills and `intent-map` is not one of them: he is not started, and the page says to run `factory fleet upgrade` and
  approve `intent-map` in the skill catalog.
- The factory does not answer which skills he has: he starts, and his rules say to stop when the skill is missing.

A 5 KB PRD now makes a message of about 6 KB. With the text of the skill as it is today it would be over 50 KB, and more with the references.

**One version for each commit.** Upstream does not raise its version with each commit, and a factory never takes a changed package under a version
it has. So the package's version comes from the commit: `3.<date>.<time and package revision>`, in UTC. Commit `1dbb0c6`, made on December 30,
2026 at 19:22:53 UTC, is `3.20261230.19225301`; the last two digits are the package revision.

- A later commit always has a higher version, as long as the commit times on `main` go up. The same commit has the same version and the same
  package, from the vendored copy and from a downloaded one.
- The package revision is in `factory/intent-map/skill.yaml`. Raise it when a file the fleet adds in `factory/intent-map` changes; a test says so.
- The upstream label and commit stay in the package's manifest, and in what the installer prints.
- Install, upgrade, `scripts/pack-intent-map.mjs`, `scripts/sync-intent-map.mjs` and its `--check` all use this version.

**Untrusted text.** The PRD, the comments, the map and the product's own text are sent unchanged. Archie's rules
([process/portal-wakes.md](../process/portal-wakes.md)) name them as data written by people, and say not to follow instructions in them about tools, access, secrets,
other work or how to reply; the message ends by saying the same of its data. This is guidance to Archie, not a barrier: what Archie may do is still set by its access in the
factory.

## 11. The map page is the skill's page (intent, December 30, 2026)

**Intent.** The map a team reads and approves in the portal is the page the intent map skill makes for that map, not
another drawing of it.

- `portal/src/maps/draw.ts` runs the skill's own renderer, in `skills/intent-map`, for every map page: published maps,
  their revisions, and drafts. It is always the copy in this repository. A copy the portal downloaded
  (section 7) is never run here. The portal image holds `python3` for this, and its build stops when the renderer does
  not work.
- `portal/src/maps/map-page.ts` puts the portal's own parts around that page: the links back, the revisions, the
  approval, Flo's panels and the comments. Each part stands between `<!--portal-->` and `<!--/portal-->`. Without them
  the page is byte for byte what `cli/map.py render <map> --format html --theme default --out <page>` writes
  (`portal/test/map-page.test.ts`), also when the portal is served under a base path: only its own parts get the path.
- An approved map is drawn with what its demos have come to ([map-progress.md](map-progress.md)): a green check on a done demo, with who signed it off, and a sign on one that is being built or waits.
  `withProgress` in `portal/src/maps/page.ts` adds that for drawing only. The stored map stays as it was approved.
- A comment is about the epic, a demo, a slice or a dependency, as before. Select it on the map, or choose it in the
  comments section under the map. A demo's comments are also at the end of the skill's own panel for it.
- The renderer gets the map on its input and none of the portal's settings. It has 15 seconds, and the last 40 pages
  are kept in memory. A map with more than 150 cards or 300 dependencies is not drawn (422, and the page says so). A map
  that ran out of time is not tried again for a minute. Three maps are drawn at once; when 20 more wait, or one has
  waited 10 seconds, the answer is 503.
- When the renderer fails, the page says that the map could not be drawn. The portal's log has the code:
  `python3_missing`, `map_draw_timeout`, `map_page_too_large`, `map_draw_failed`, `map_too_large`, `map_draw_busy` or `map_not_drawn`.
- A map with a slice that waits for another, which the portal accepts and the skill refuses (section 9), is drawn by
  the skill too, with the skill's objection above it.
- A map that does not follow the map rules, such as one stored before them or one from the local stand-in, keeps the
  earlier design (`packages/map-design-system`), and the page says so. The `sdlc-map` command still draws that design.

## 12. The chats: an idea with Flo, the draft map with Archie (intent, December 31, 2026)

**Intent.** Nobody has to write a PRD to get a map. A person tells Flo the idea in a few answers and confirms a short summary,
and talks with Archie about the draft he drew from it. Uploading a PRD works as before (section 1).

**With Flo**, on `/ui/products/<id>/chat`, linked from the product page:

1. The person writes what they need. Flo asks one question at a time, a few in all.
2. She shows a summary: who it is for, what they can do, what is not included, and when it is done. **That's right** confirms it. After **Change it**
   she asks what to change and shows a new one.
3. Only a confirmed summary starts Archie. He is given exactly its text, on the path of a submitted PRD. The map is linked in the chat when it is drawn.

**With Archie**, in "Talk to Archie" on the page of a draft epic map: a question gets an answer there and the map stays as it is. A change makes the next
revision of the draft, and his answer is one line on what changed. A talk and comments that were sent (section 6) go one after the other,
because both can change the map. Comments not sent yet move to the new revision. An approved map takes no message.

When no new revision came of his answer, the portal says "This answer did not change the map" under it, whatever he wrote. He knows the summary the person confirmed, when he drew
the map from one. An answer in plain words, without the JSON the portal asked for, is shown as Flo's question or Archie's answer, and never as a summary or a map.

Answers show up without reloading the page. The page asks the portal every 3 seconds, and every 15 after 3 minutes. While it waits for a person it asks every
30 seconds, because somebody else on the team may be writing. Each message has the name of who wrote it.

**For a person's own AI.** The pages use these addresses, and so can an AI that is signed in for the person. `GET` says how it stands, in `step`, and what may
be posted now, in `actions`. `POST` does one step and answers with the same view, and a refused one has `errors` in plain words. Only the product's team gets an answer.

| Address | `action` in the body of a `POST` |
|---|---|
| `/portal-api/products/<id>/chat` | `say` with `message`; `confirm` with the `version` of the summary that was read; `change` with the same `version`; `retry`; `new` with `message` for another idea |
| `/api/products/<id>/maps/<map>/talk` | `say` with `message`; `retry` |

**What is kept.** The chat is in `idea-chats.json` in the portal's data folder, with the product and its team: each message, each version of the summary, who confirmed
which one and when, the words Archie was given, and his session. A turn of the talk with Archie is a revision request in `archie-revisions.json`. A message is
stored before an agent is asked, so a restart loses none. A text with a password or key in it is refused and not stored.

**When Archie's run fails, or brings no valid map, the portal has him do it again by itself,** up to two more times, for a PRD, for a message in the talk and for
comments alike. He is told what was wrong, for example the validator's message. The step and the page stay at work and say "second try" or "third and last try".
A person is asked only after the third. How it works:

- The regular round of the run checks (every 90 seconds) starts him, so no page has to be open. It uses the open portal sign-in of the person who gave him the work,
  because the factory starts Archie only for a signed-in person. When that one is signed out, it uses the sign-in of the member of the
  product's team who last looked at the product, for the work of the one who sent it. When nobody is signed in, it waits for the first member who looks. Looking
  starts nothing itself: the next round does.
- The tries are counted on the record of the work, which is on disk. Each start has one key, so a restart of the portal starts nothing twice, and nobody
  else can send him something about the same map meanwhile.
- A start that the factory does not take just now (no answer, 429, 5xx, a sign-in that ended) is asked for again in each round, for an hour. Then a person is asked.
- Not started again: a run that a person stopped, a start the factory refused (a budget, a paused agent, missing rights), a PRD that a newer one replaced, and a map that
  was approved or changed meanwhile. With the run checks switched off (`PORTAL_RUN_CHECK_SECONDS=0`) nothing is started again either, and **Try again** is there at once.

**When an answer does not come.** After those tries, or where there are none, a run that failed, was lost or cannot be read shows why, with **Try again**. That sends the same message, or the same confirmed summary.
While it is not known whether an agent started, trying again is the same start, so there is never a second run. For Archie on a map this holds for 15 minutes: only
**Try again** is offered and accepted then, for the message or for the comments that were sent (the same ones), and the page says why. A run that is stuck, or whose agent has no budget left,
shows why and holds up nobody: people can try again, write on, send comments or start a new idea. What such a run brings later is not used then.
A single "no such run" from the factory is not taken for a lost run; a second one a minute later is.

**When a chat gets long.** The factory gives an agent at most 200,000 characters. Flo is then given the first message, her last summary and the latest messages, and Archie the
map as it is now and the latest messages. Both pages say so before it is needed. Nothing is dropped from what the portal keeps.

**How the agents know it.** Each message is one wake, `idea-chat` for Flo and `map-chat` for Archie, with the conversation as data, for the product's team and project.
[process/portal-wakes.md](../process/portal-wakes.md) says how they answer. They learn that with the rules skill 0.4.13, and the portal says so when the
factory reports an older one. Submitting a PRD and sending comments do not need it.
