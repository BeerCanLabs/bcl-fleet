# process/

Who does what, when. Plain Markdown plus machine-readable rule files so any harness, including external ones such
as Claude Desktop, can read and follow them. This layer has no code and names no harness.

| File | What it covers |
|---|---|
| [roles.md](roles.md) | Flow, Cody, Rev (required), Archie (optional), and later roles |
| [workflow.md](workflow.md) | The delivery loop: Ready story to merged PR |
| [sprints.md](sprints.md) | On-demand 4-hour sprint blocks, planning before, live demo after, one sprint issue per sprint |
| [definition-of-ready.md](definition-of-ready.md) | When a story may start |
| [definition-of-done.md](definition-of-done.md) | When a story is finished |
| [quality-dial.md](quality-dial.md) | Review levels, jury, merge gate, spec as source of truth |
| [secrets-rule.md](secrets-rule.md) | The hard rule: never write a secret to text or agent-readable storage |
| [templates/](templates/) | DoR templates (story, epic, sprint) |
