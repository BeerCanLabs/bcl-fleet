# What an approved map says about its demos

A product team looks at its map in the Product Portal to see what is done, what is in progress, and what waits for whom. It
does not have to follow the board. The page updates itself every 15 seconds while it is open.

- **All maps:** `/ui/products/<product>/maps` says how many demos of each approved map are done, and how many wait.
- **One map:** `/ui/demos/<product>/<map>` has each demo with its state, and the forms to sign off and delegate. When a
  deployment of the product with an http or https address is recorded, **Open <product>** is at the top, and
  `GET /api/demos/...` has the address in `product.url`. The
  approved map's own page links to it.

## The states

The states are worked out by fixed rules from what was recorded, each time somebody looks. The approved map is never
changed. `portal/src/maps/progress.ts` holds the rules; the first one that fits counts.

| State | When |
|---|---|
| Waiting on a person | A story of the demo waits for somebody (Flo says whom and why), or it stopped because a budget is spent. Said also while other stories of the demo go on |
| In progress | A story of the demo is being worked on |
| Waiting on other work | A story cannot start yet: it needs another story or demo, or the limit of stories at once is reached |
| Waiting on Flo | A story is not Ready yet while others are done, or was given back or reopened, and nobody works on it |
| In progress | Its stories are done, but the demo's own checks have not run on them yet or failed, or somebody tried the demo and it was not right |
| Done | A demo that needs no person (DETERMINISTIC): its checks passed |
| Waiting on your team: ready to try | A demo that needs a person (INTERACTIVE, or User-facing on newer maps): its checks passed |
| Done | The same demo, once it is signed off |

A demo stops being done when one of its stories is reopened, a story is added to it or taken away, its checks fail, or the team takes the
sign-off back. After rework, the checks run again and an interactive demo is tried again.

## What each story took and cost

Below the demos, the team sees each story of the map with when it started, how long it took and what it cost. Somebody who
is only asked to sign off does not see this.

- **Time:** from its first start until it was done, also when it stopped or was given back in between.
- **Cost:** the runs for that story, as the factory measured them. A helper's run counts for the story of the run it helped: Cody, Rev and his jurors, Tessa, Thanos
  and Flo. "So far" means that a run may still spend. Cloud resources are not in it, and neither are runs for the whole
  phase or the epic.

## Which demo a story is for

The story's header names the map and the demo ([flow-handoff.md](flow-handoff.md#stories-of-an-approved-intent-map)), and
Flo passes both on when she asks what may start. A story without a place, or with one that is not on an approved map, is
started as before. The team sees it under "Not on a map".

Flo names every open story of the epic as soon as she reads it, also one that is not Ready yet (`ready: false`) and before there
is a phase, so the page lists the stories that have not started and a demo is not called finished while one of its stories is still
to come. She has no demo checked while a story that names it is open. A story that will not be built is `dropped`, and its demo no longer waits for it. A demo
that only shows what others built has no story that names it. It is checked once the demos it needs are green, and again when one of them
is checked again. A demo without a story that other work waits for is named in `demos_without_stories`, so that Flo looks
for its stories.

## When a changed map is approved

Of the approved maps of one epic, the last one approved counts. While a changed map waits for approval, work goes on from that one
([definition-of-ready.md](../process/definition-of-ready.md#the-epic-gate)). No stored record is rewritten, and no story text or
signature changes: `portal/src/maps/changed-map.ts` works out what holds now, each time somebody looks.

- **A demo that is the same on both maps goes on.** Its stories, checks, sign-off, the team's own words and whom the team named
  count on the new map, also while the stories still name the earlier one. The Ready check answers the same way.
- **The same** means the whole demo as it stands on the map, with its slice (`lane_id`). Only its number, its phase and its
  progress (`status`, `status_tone`, `completed`, `progress`, `sign_off`) may differ. A reworded demo is a changed one.
- **A changed demo starts anew,** and is signed off anew. A story of the old one is not Ready, and the reason names the demo and
  what is different. Such a story is not offered to start. One that runs goes on until its round ends; then it gives
  its place back, and starts on the new demo like any new story. The
  new map's page lists those that are not done (`left_behind`). Nothing is closed or deleted. The changed demo is not checked
  before a story is linked to it as it is now.
- **Changed and changed back** by a third map: its first stories count again, but it is checked and signed off again, because
  something else was built in between.
- **Whoever was named for every demo of the earlier map** may sign off the demos that are the same, and no other.
- **Addresses with the earlier map** lead to the one that counts. What is said there about a changed demo is refused
  (`demo_changed`), because it was about another demo.

## Signing off

The rule is the owner's: [process/phases.md](../process/phases.md#when-a-demo-is-green).

- **Who:** anyone on the product team, and whom the team asked. `mayActForTeam` in `portal/src/maps/progress-routes.ts` is
  the one place that decides who acts for the team.
- **What is recorded:** the demo, the map's revision, who signed, for the team directly or by which delegation, when, what
  was seen, the commit the checks ran on, and a link if there is one. Records are only added. Taking a sign-off back is a
  record too, and so is "it is not right yet": the demo is then in progress until it was checked again,
  or the team takes that answer back.
- **What has to be tried:** the interactive steps on the map, unless the team writes its own words.
- **Where to try it:** the page links to the running product when Flo knows its address. She takes it from the status
  `thanos/deploy/<environment>` that Thanos posts on the deployed commit. Only an https address is shown.
- **Delegating:** to a person, by the name they sign in with, or to an agent that has a tool for it (Tessa,
  `demo_sign_off` in `skills/qa`); for one demo or for every demo of the map. Anyone on the team can end it. What was
  signed before stays signed.
- **Not what you tried any more:** when the demo was worked on and checked again after the page was opened, the page says so
  and the sign-off is refused once, so that it is tried again.
- **Flo is told at once** when somebody signs off, takes it back, or gives a demo that is ready to an agent (event
  `demo-changed`, with that person's own factory authorization). Not everybody may start Flo on the factory. When she
  cannot be told, the record stays, the page says so, and anyone on the team who may can press **Tell Flo**. An agent that signs off tells her itself.
- **Somebody outside the team** sees the demos of that map and nothing else of the product, as long as the delegation lasts.

## Addresses

| Address | Who | What |
|---|---|---|
| `GET /api/demos/:product/:map` | the team, whom it asked | The states, and for the team the delegations |
| `POST /api/demos/:product/:map/sign-offs` | the team, whom it asked | `demo`, `seen`, `right` (false: it is not right yet), `link`, and `checked` from `try_it` to be sure nothing changed |
| `POST /api/demos/:product/:map/withdraw` | the team | `demo`, `reason` |
| `POST /api/demos/:product/:map/tell-flo` | the team | Wakes Flo |
| `POST /api/demos/:product/:map/interaction` | the team | `demo`, `text`; empty text goes back to the map's steps |
| `POST /api/demos/:product/:map/delegations` | the team | `to` (`kind`, `id`), and `demo` for one demo |
| `POST /api/demos/:product/:map/delegations/:id/end` | the team | |
| `POST /api/products/:product/stories/waiting` | Flo | `story`, `on`, `reason`; `on: null` when it waits for nobody |
| `POST /api/products/:product/stories/demo-check` | Flo | `map`, `demo`, `passed`, `commit`, `evidence`, and `address` of the running product when it is known |

`POST .../stories/next` takes `map`, `demo` and `ready` for each story, and keeps a new story waiting while a demo its own demo needs
is not done. Without `phase` it only records which demos stories with `ready: false` are for. `GET .../stories` has the states of every approved map that counts now in `maps`. `POST .../stories/finish` takes `reopened` and `dropped`.

Records: `<data folder>/map-progress/<product>.json`. Tests: `portal/test/map-progress.test.ts`.

## What it does not know

- It is as current as Flo's last report. It does not read GitHub.
- Whether a check that Flo reports really ran: it keeps the commit and the evidence, for people to look at.
- Whether Flo named every story of a demo. She checks GitHub before she has the demo's checks run.
- Maps approved before this have no linked stories until Flo passes them on.
