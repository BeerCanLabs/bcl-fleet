# process/

Who does what, when. Plain Markdown plus machine-readable rule files so any harness, including external ones such
as Claude Desktop, can read and follow them. **This layer is the source of truth**: code is generated from or checked
against it. It has no code and names no harness.

| File | What it covers |
|---|---|
| [hard-rules.md](hard-rules.md) | Rules no configuration can turn off: no hard-coded tunables, secrets never in text, nits never block |
| [roles.md](roles.md) | Flow, Cody, Rev (required), Archie (optional), and later roles |
| [workflow.md](workflow.md) | The delivery loop: Ready story to Done (with diagram) |
| [sprints.md](sprints.md) | On-demand sprints: duration sizes stories, budget caps spend, one sprint issue, planning before and demo after |
| [sprint-breakdown.md](sprint-breakdown.md) | PRD to epics to stories to demonstrable slices; epic visual maps, minimum-sprint sizing, and sprint review demos |
| [definition-of-ready.md](definition-of-ready.md) | Required fields, the five lenses, configurable signers |
| [definition-of-done.md](definition-of-done.md) | When a story is finished: deploy to the configured environment if the product deploys, otherwise merged with green CI |
| [quality-dial.md](quality-dial.md) | Review levels, jury, merge gate |
| [tunables.md](tunables.md) | Every per-product setting and its default |
| [secrets-rule.md](secrets-rule.md) | The hard rule: never write a secret to text or agent-readable storage |
| [templates/](templates/) | DoR templates (story, epic, sprint), JSON Schemas and a validator |
