# Harness contract

## Events in

Every wake carries exactly one event (`schemas/event.schema.json`). No polling, no sleep loops.

| Event | Sent to | When |
|---|---|---|
| `ux-designer-wake` | UX Designer | Flow wakes the optional UX Designer when `fleet.uxDesigner` is set. The agent starts, loads `skills/ux-designer`, and replies. It cannot merge or deploy ([process/ux-designer-live.md](../process/ux-designer-live.md)) |
| `story-grooming` | Flow | A drafted story enters grooming. When `fleet.uxDesigner` is set and the story adds a new screen, Flow wakes the UX Designer ([process/ux-grooming.md](../process/ux-grooming.md)) |
| `story-ready` | Flow | A story's DoR is fully signed and its epic gate holds (approved epic map, story in a slice) |
| `epic-map-changed` | Flow | An epic map data file changes on the default branch. Flow sets `epic-map:proposed`, posts the new map on the epic, and re-checks the epic's stories: they lose Ready until the map is approved again |
| `epic-map-approved` | Flow | The label `epic-map:approved` is applied. Flow accepts it only from a human whose role signs the product lens; otherwise it reverts the label |
| `phase-start` / `phase-end` | Flow | The owner starts a phase, or the phase ends when each of its slices has been demoed and accepted. `phase.duration_hours` is unset unless the owner set a time box for this phase at start. A slice starts only after the slices it depends on are accepted, not after the whole previous phase |
| `pr-opened` / `pr-updated` | Flow, Rev | A fleet PR opens or its head changes |
| `review-requested` | Rev | Flow hands a PR to review |
| `ux-review-requested` | UX Designer | Flow hands a screen-changing PR to the UX Designer, only when `fleet.uxDesigner` is set |
| `helper-ended` | Rev | A juror run ends |
| `check-completed` | Flow | Required CI finishes on a head |
| `review-outcome` | Flow, Cody | Rev posts a verdict |
| `ux-verdict` | Flow | The UX Designer posts approve, or changes requested with the failed checklist rows. This is not a `review-outcome` and does not start a Rev round |
| `deploy-completed` | Flow | A deploy to the product's configured environment after a merge finishes (success or failure, with smoke-check result). Emitted only when `deploy.enabled` is true. |
| `fleet-paused` / `fleet-resumed` | all | Kill switch toggled |

## Messages and status out

An agent turn ends with one message (`schemas/agent-message.schema.json`): status (`done`, `waiting`, `failed`,
`refused`), a one or two sentence summary, structured outputs from skills, and the events it asks the harness to
emit next (hand-offs). A harness must report a turn that did nothing as `waiting` or `failed` with a reason, never
as `done`.

## Helpers

A harness that supports helpers (subagents) lets Rev start `review.juror_count` juror runs on distinct models of
`review.juror_model_tier` and wakes Rev with `helper-ended` for each. A harness without helpers runs the juror reviews
as separate skill calls.

A juror run must be able to receive the **whole diff** up to `review.diff_split_limit_bytes` plus about 10 KB of
framing. A harness whose helper prompt limit is smaller must run jurors as full agents that fetch the diff
themselves (docs/rev-flip.md, Q5).

## Guarantees a harness must give

- Delivers each event at least once; agents are idempotent by the keys skills declare.
- Applies the access layer: agents never receive raw credentials.
- Enforces the secrets rule on anything it persists (transcripts, memory, logs).
- Honors the fleet kill switch.
- Gives agents the product's **resolved configuration** (portal overrides on code defaults) and its version, and
  keeps the last resolved configuration per product so a portal outage never falls back to code defaults
  (process/hard-rules.md).
