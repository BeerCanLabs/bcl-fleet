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
- The install gives Archie the intent map skill `intent-map` 3.0.0 (the latest `BeerCanLabs/intent-map` `main`, vendored at `1525ddb`), in place of the fleet's `epic-map` skill ([install-path.md](it/install-path.md)). The factory can only adopt a skill registered in its skill catalog. This repo builds a factory package for `intent-map` 3.0.0 from the whole skill, with the unchanged skill's files at the package root, but the factory's skill check refuses that package because the unchanged skill hard-codes `json-schema.org` and `www.w3.org` ([install-path.md](it/install-path.md), "Archie's intent map skill package").

## The intent map skill

The intent map skill is `intent-map` in `BeerCanLabs/intent-map` (checked at `1525ddb`, December 20,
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

**What Archie is given** (`input`):

- `event`: `{ "type": "prd-submitted", "product": <product id> }`
- `source`: `"product-portal"`
- `submittedBy`: the member's factory actor
- `product`: `{ "id", "name", "kind", "purpose", "repos", "board" }`
- `prd`: the PRD text as submitted
- `skill`: `{ "id": "intent-map", "source": "BeerCanLabs/intent-map", "commit": <intent-map commit>,
  "instructions": <the intent map skill's SKILL.md>, "files": { <path>: <content>, ... },
  "filesArchive": { "format", "paths", "sha256", "data" } }`.
  The instructions travel with the request so Archie has the skill for this run even when the skill is not
  adopted on Archie in the factory. `SKILL.md` sends the agent to `references/` for the breakdown rules,
  classification, data contract, lanes, phases and visual standards, and to `python3 cli/map.py` to classify,
  derive, validate, convert and render maps. So `files` carries those files unchanged, by their path in the
  skill: every file in `references/` and `cli/`. The files `cli/map.py` runs (`core/`, `render/` and
  `schemas/`) are also sent, unchanged, but not as text: together with `SKILL.md` they are about 260 KiB as
  JSON, and the factory accepts a wake body of up to 256 KiB (`MAX_BODY`, factory
  `packages/control-plane/src/app.ts`), even with no PRD. Instead they travel in `skill.filesArchive`:
  `{ "format": "json-map-gzip-base64", "paths": [...], "sha256": <hex>, "data": <base64> }`. `data` is the
  base64 of the gzip of a JSON object that maps each path (`core/validate.py`, `render/themes/default.json`, ...)
  to that file's unchanged text; `paths` lists those paths and `sha256` is the SHA-256 of the JSON object before
  gzip. Compressed this way, those 17 files are about 61 KiB, and a wake with `SKILL.md`, `references/`, `cli/`
  and the archive is about 120 KiB with the GA test PRD. Archie unpacks it with Python 3 standard library only,
  into the folder where it writes `SKILL.md` and `files`:

  ```python
  import base64, gzip, hashlib, json, os
  archive = skill["filesArchive"]
  raw = gzip.decompress(base64.b64decode(archive["data"]))
  assert hashlib.sha256(raw).hexdigest() == archive["sha256"]
  for path, text in json.loads(raw).items():
      os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
      with open(path, "w", encoding="utf-8") as f:
          f.write(text)
  ```

  `message` tells Archie this, and the files it writes are the skill's files byte for byte. The fleet does not
  change any file of the skill to make it fit.
  When a large PRD leaves less room, the portal leaves parts out in this order, and names every file it left out
  in `skill.filesOmitted`: first `filesArchive` (the files `cli/map.py` runs), then `cli/`, then `references/`.
  `SKILL.md` is always sent. If the PRD is so large that even `SKILL.md` and the PRD do not fit under the limit,
  the portal does not call the factory, and the Archie run is recorded as failed: "The PRD and the intent map
  skill are too large to send to Archie: the factory accepts at most 256 KiB."
  Without `filesArchive`, Archie can read the references and the CLI source, but running `python3 cli/map.py`
  fails (`No module named 'core'`). Those files then reach Archie only if the skill is adopted on it in the
  factory, or if Archie fetches the public `BeerCanLabs/intent-map` repository at `skill.commit` itself.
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
