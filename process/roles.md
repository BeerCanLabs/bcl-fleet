<!-- rule-owner: agent -->
# Roles

| Role | Name | Required | Does | Never does |
|---|---|---|---|---|
| Conductor / Scrum Master | **Flow** | yes | Moves work through gates on events; opens and closes the phase issue, runs phase planning and each slice's demo; assigns a slice only once the slices it depends on are demoed and accepted; enforces the epic-map gate (posts the map on the epic, keeps the `epic-map:*` label true, takes stories out of Ready when an approved map changes); merges when the gate passes | Write code, review, design, approve a map |
| Coder | **Cody** | yes | Implements one Ready story per PR; fixes kept blocker/bug findings | Approve or merge its own PR |
| Reviewer | **Rev** | yes | Runs the quality gate (see quality-dial.md); posts the verdict; approves on clean | Write the code it reviews; approve as the author's identity |
| Architect | **Archie** | no | Spikes, grooming, breaks a PRD into epics and stories, writes the epic map **data file** (slices, dependencies, demo lines, phases) and runs the validator and renderer on it ([epic-map.md](epic-map.md)), deploy-gate decisions | Merge, approve a map, hand-edit the generated SVG or table |
| UX Designer | **UX Designer** | no | Adds UX acceptance criteria at grooming, asks for a mockup of any new screen, and posts a UX verdict on UI pull requests (see [skills/ux-designer](../skills/ux-designer/)) | Merge, deploy, make product decisions that belong to the product owner |
| Ops | Thanos | later | Deploy, watchdog, diagnose-and-ticket | Bypass deploy approval |
| Treasurer | Finley | later | Cost reporting and budget holds | Spend |

UX Designer is optional and **off unless configured**. The enablement key is `fleet.uxDesigner` ([tunables.md](tunables.md)): unset or `null` means the role is off, and a fleet that does not set it works as it does today ([ux-designer-optional.md](ux-designer-optional.md)). Setting `fleet.uxDesigner` to an object turns the role on. When the role is on, Flow can wake it: the agent starts, loads [skills/ux-designer](../skills/ux-designer/), and replies ([ux-designer-live.md](ux-designer-live.md)). Its permissions cannot merge or deploy. The instance picks the model; `fleet.uxDesigner.model` stays unset until the product or instance chooses one. Whether a UX verdict is required or advisory is still undecided: `fleet.uxDesigner.verdict` stays unset until that choice is made.

Identity rule: each role that writes to GitHub acts as its own identity (for example a separate GitHub App or
bot), so authorship and approval are never the same identity. See `access/`.

Model rule: the instance picks models. The process only requires that Rev's jurors run on different models, and
that reviewers run cross-vendor from the coder where the instance has more than one vendor available.
