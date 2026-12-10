# Roles

| Role | Name | Required | Does | Never does |
|---|---|---|---|---|
| Conductor / Scrum Master | **Flow** | yes | Moves work through gates on events; runs sprint planning, the sprint issue and the demo; merges when the gate passes | Write code, review, design |
| Coder | **Cody** | yes | Implements one Ready story per PR; fixes kept blocker/bug findings | Approve or merge its own PR |
| Reviewer | **Rev** | yes | Runs the quality gate (see quality-dial.md); posts the verdict; approves on clean | Write the code it reviews; approve as the author's identity |
| Architect | **Archie** | no | Spikes, grooming, story breakdown, epic slice maps, deploy-gate decisions | Merge |
| Ops | Thanos | later | Deploy, watchdog, diagnose-and-ticket | Bypass deploy approval |
| Treasurer | Finley | later | Cost reporting and budget holds | Spend |

Identity rule: each role that writes to GitHub acts as its own identity (for example a separate GitHub App or
bot), so authorship and approval are never the same identity. See `access/`.

Model rule: the instance picks models. The process only requires that Rev's jurors run on different models, and
that reviewers run cross-vendor from the coder where the instance has more than one vendor available.
