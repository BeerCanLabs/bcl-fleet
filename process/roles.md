<!-- rule-owner: agent -->
# Roles

| Role | Name | Required | Does | Never does |
|---|---|---|---|---|
| Conductor / Scrum Master | **Flow** | yes | Moves work through gates on events; opens and closes the phase issue, runs phase planning and each slice's demo; assigns a slice only once the slices it depends on are demoed and accepted; enforces the epic-map gate (posts the map on the epic, keeps the `epic-map:*` label true, takes stories out of Ready when an approved map changes); sends deploy-repo pull requests to Rev's pin check first; merges when the gate passes, including a pin-check approval on a pin-only head | Write code, review, design, approve a map |
| Coder | **Cody** | yes | Implements one Ready story per PR; fixes kept blocker/bug findings | Approve or merge its own PR |
| Reviewer | **Rev** | yes | Runs the quality gate (see quality-dial.md); posts the verdict; approves on clean; runs the pin check on a deploy-repo pull request and approves a pin-only head with no jurors | Write the code it reviews; approve as the author's identity |
| Architect | **Archie** | no | Spikes, grooming, breaks a PRD into epics and stories, writes the epic map **data file** (slices, dependencies, demo lines, phases) and runs the validator and renderer on it ([epic-map.md](epic-map.md)), deploy-gate decisions | Merge, approve a map, hand-edit the generated SVG or table |
| Ops | Thanos | later | Deploy, watchdog, diagnose-and-ticket | Bypass deploy approval |
| Treasurer | Finley | later | Cost reporting and budget holds | Spend |

Identity rule: each role that writes to GitHub acts as its own identity (for example a separate GitHub App or
bot), so authorship and approval are never the same identity. See `access/`.

Model rule: the instance picks models. The process only requires that Rev's jurors run on different models, and
that reviewers run cross-vendor from the coder where the instance has more than one vendor available.
