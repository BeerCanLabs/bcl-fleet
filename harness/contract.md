# Harness contract

## Events in

Every wake carries exactly one event (`schemas/event.schema.json`). No polling, no sleep loops.

| Event | Sent to | When |
|---|---|---|
| `story-grooming` | Flo | A drafted story enters grooming. When `fleet.uxDesigner` is set and the story adds a new screen, Flo wakes the UX Designer ([process/ux-grooming.md](../process/ux-grooming.md)) |
| `ux-designer-wake` | UX Designer | Flo wakes the optional UX Designer when `fleet.uxDesigner` is set. The agent starts, loads `skills/ux-designer`, and replies. It cannot merge or deploy ([process/ux-designer-live.md](../process/ux-designer-live.md)) |
| `story-ready` | Flo | A story passes its DoR: its intent map is approved, or it is fully signed, and its epic gate holds (approved epic map, story in a slice) |
| `epic-map-changed` | Flo | An epic map data file changes on the default branch. Flo posts the new map on the epic and re-checks the epic's stories. A map in the old `.yaml` format gets `epic-map:proposed`, and the stories lose Ready until it is approved again. An `epic-map-v3` was approved in the Product Portal before it got here, so a story stays Ready when the Ready check says so |
| `epic-ready-for-review` | Flo | An epic passes the rest of its readiness check (fields, product lens or an approved intent map, valid map). Flo asks Rev for the two-pass epic review |
| `epic-review-outcome` | Flo, Archie | Rev posts the epic round report. A send-back goes to Archie with the surviving findings; a clean round passes the epic to the team for approval, and Flo runs the Ready check on the epic's stories again when a changed map was merged before it |
| `epic-map-approved` | Flo | The label `epic-map:approved` is applied. Flo accepts it only from a human whose role signs the product lens; otherwise it reverts the label |
| `phase-start` / `phase-end` | Flo | The owner starts a phase, or the phase ends when each of its demos is green (process/phases.md). `phase.duration_hours` is unset unless the owner set a time box for this phase at start. A slice starts only after the demos it needs are green, not after the whole previous phase |
| `pr-opened` / `pr-updated` | Flo, Rev | A fleet PR opens, its head changes, or a draft is marked ready for review. A pull request in the product's deploy repo goes to Rev's pin check first (`process/pin-pull-requests.md`) |
| `qa-requested` | Tessa | Flo asks Tessa to QA a story PR head |
| `qa-result` | Flo | Tessa reports a `qa-result` (`schemas/qa-result.schema.json`). Flo moves the story to review on pass, or sends it back to Cody with the failing criteria on fail |
| `review-requested` | Rev | Flo hands a PR to review, or to the pin check when the pull request is in the deploy repo |
| `ux-review-requested` | UX Designer | Flo hands a screen-changing PR to the UX Designer, only when `fleet.uxDesigner` is set |
| `helper-ended` | Rev | A juror run ends |
| `coder-ended` | Flo | A run of Cody ends, whatever its outcome. The event names the `repo`, the story (`issue`) and the run (`payload.run`). Flo asks which stories may start and checks at once whether this story waits for something or its run was lost (process/workflow.md, step 7). With a harness that does not send it, a story whose run was lost is checked at Flo's next event, or a person on the product gives its place back in the portal |
| `check-completed` | Flo | Required CI finishes on a head |
| `review-outcome` | Flo | Rev posts a verdict. Flo wakes Cody for a send-back, once the round and the budget allow it |
| `deploy-setup` | Thanos | Flo asks for what the product's first deploy needs. The event has `repo`, `epic`, `product_id` and `map_id` |
| `deploy-ready` | Flo | Thanos's answer to `deploy-setup`: `outcome` is `ready`, `no-deploy`, `person` or `failed`, with `needs` ([docs/flow-handoff.md](../docs/flow-handoff.md#the-first-deploy)) |
| `story-merged` | Thanos | Flo merged a story of an approved map. The event has `repo`, `story`, `pr`, `commit`, `epic`, `product_id` and `map_id`. He waits until that commit is deployed |
| `story-deploy` | Flo | Thanos's answer to `story-merged`: `outcome` is `deployed` (with `sha`), `no-deploy`, `cody`, `person` or `failed`, with `needs` ([docs/flow-handoff.md](../docs/flow-handoff.md#from-the-first-story-to-done)) |
| `story-deployed` | Tessa | The merged story is deployed. The event of `story-merged`, with `sha`, the version that runs. She tests it there |
| `story-tested` | Flo | Tessa's answer to `story-deployed`: `outcome` is `tested`, `not-tested` or `not-deployed`. The result itself is on the pull request |
| `demo-to-try` | the agent the team named | A demo is ready, and the team lets this agent try it for them |
| `ux-verdict` | Flo | The UX Designer posts approve, or changes requested with the failed checklist rows. This is not a `review-outcome` and does not start a Rev round |
| `pr-comment` | Flo | A comment lands on a fleet pull request, or on the story it closes while that story is stopped; the event names the pull request in both cases. A comment from someone on the team on a stopped or blocked story's pull request wakes the story and resets its count of failed attempts ([process/review-loop.md](../process/review-loop.md#when-a-story-stops)). A comment `late blocker: accept` makes Flo run the merge gate, which says whether Rev counts the round again ([process/severity-rubric.md](../process/severity-rubric.md#a-blocker-found-late)) |
| `demo-changed` | Flo | A demo of an approved map was signed off or found not right, its sign-off was taken back, an agent was asked to try it, or its own checks ran. The Product Portal sends it when a person did it; an agent asks for it at the end of its turn, with `payload.map`, `payload.demo` and, for checks, `payload.commit` and `payload.checks`. Flo reads the states and asks which stories may start ([docs/map-progress.md](../docs/map-progress.md)) |
| `deploy-completed` | Flo | A deploy to the product's configured environment after a merge finishes (success or failure, with smoke-check result). Emitted only when `deploy.enabled` is true. |
| `deploy-failed` | Thanos | A CI/CD deploy of the product failed. Sent once by the deploy job itself, with the commit, the environment and the reason ([thanos-environments.md](../docs/thanos-environments.md), section 4d). A deploy that works sends nothing |
| `checks-failed` | Thanos, Cody | The checks of the pull request with an approved map do not pass. Flo sends it to the agent who can solve that, with each check's name, conclusion, summary and address. That agent wakes Flo when it is done ([process/portal-wakes.md](../process/portal-wakes.md)) |
| `fleet-paused` / `fleet-resumed` | all | Kill switch toggled |
| `recovery-scan` | Flo | Catch-up after un-pause. Names one product (or a resume `cursor`) and a `limit`. Touches only that bound, then emits the next cursor if work remains |

## Messages and status out

An agent turn ends with one message (`schemas/agent-message.schema.json`): status (`done`, `waiting`, `failed`,
`refused`), a one or two sentence summary, structured outputs from skills, and the events it asks the harness to
emit next (hand-offs). A harness must report a turn that did nothing as `waiting` or `failed` with a reason, never
as `done`.

## Helpers

A harness that supports helpers (subagents) lets Rev start `review.juror_count` juror runs on distinct models of
`review.juror_model_tier` and wakes Rev with `helper-ended` for each. A harness without helpers runs the juror reviews
as separate skill calls. The packaged tool `review_run_round` does this on a factory
([docs/rev-flip.md](../docs/rev-flip.md#6-helper-wakes)).

A `helper-ended` event carries `repo`, `pr`, `head_sha` and `helper_run`. Rev reads that one pull request's round
record and confirms the pointer before acting. It does not list pull requests in every configured repo to find the
round.
The same helper support lets Cody start helpers inside one story for separable work (for example browser tests
alongside UI). Helpers do not open their own pull requests and do not create a second coder. Cody stays one coder
([process/frontend.md](../process/frontend.md)).

A juror run must be able to receive the **whole diff** up to `review.diff_split_limit_bytes` plus about 10 KB of
framing. A harness whose helper prompt limit is smaller must run jurors as full agents that fetch the diff
themselves.

## Guarantees a harness must give

- Runs one agent several times at once when it can, each run with its own workspace, so Flo can have
  `stories.max_parallel` stories in progress (process/workflow.md, step 7). A harness that runs an agent once at a time
  queues the next run, or refuses it plainly; the stories then run one after the other.
- Delivers each event at least once; agents are idempotent by the keys skills declare.
- Applies the access layer: agents never receive raw credentials.
- Enforces the secrets rule on anything it persists (transcripts, memory, logs).
- Honors the fleet kill switch.
- Gives agents the product's **resolved configuration** (portal overrides on code defaults) and its version, and
  keeps the last resolved configuration per product so a portal outage never falls back to code defaults
  (process/hard-rules.md).
- Scopes every pull-request, story, or product event to the repo named on that event. The harness does not hand
  agents a fleet-wide repo list or a fleet-wide config blob, and it does not wake an agent to scan every fleet
  repo because one pull request changed ([process/scale.md](../process/scale.md)).
- On `fleet-resumed`, starts recovery per product or as bounded, resumable `recovery-scan` deliveries. One wake
  never walks the whole fleet in a single serial pass.
- Lets agents read a repo's settings for that repo when needed (product record, resolved portal config, that
  repo's `sdlc.yaml`). Adding a registered repo does not require redeploying the agents.
- Lets agents push to the product repo, or reports `push_unavailable`. If there is no remote or no permission to
  push, the harness stops and asks. It never falls back to local-only (process/work-online.md).
- Treats GitHub as the system of record: issues, pull requests, pushed branches, board columns and handoff notes.
  A new session with no local files can resume a run from GitHub alone.
- During a run, keeps every item's board column matched to its real state.
