# skills/

Portable skill definitions. Each skill is a contract, usable as an agent skill or exposed as an MCP tool:
id, version, inputs (JSON Schema), outputs (JSON Schema), errors, side effects, and what it needs from `access/`.
A skill never names a harness and never holds a credential.

See [SKILL_SPEC.md](SKILL_SPEC.md) for the format. The skills the fleet agents adopt (`board-ops`, `epic-map`,
`onboard-product`, `review`, `rules`, `self-check`, `stories`, `tally`, `triage`, `qa`, `qa-browser`, `qa-load`, `aws-deploy`, `cloud-deploy`) are also factory skill packages: their
`skill.yaml` is the factory manifest and their contract is in `fleet-skill.yaml`. [ACCESS.md](ACCESS.md) lists every GitHub, GraphQL and portal call the agents make, with and without a tool; after changing
a call, run `python3 scripts/skill-access.py`.

| Skill | Purpose | Status |
|---|---|---|
| [qa/](qa/) | Tessa's independent acceptance-criteria run; returns one `qa-result` | gate tool `qa_result_gate`; the run is a contract draft |
| [rules/](rules/) | Every agent's rule sheet, made from `process/`, and the check of who may change a rule | tools `rules_sheet`, `rules_check_change` |
| [self-check/](self-check/) | Cody checks the tests and every acceptance criterion before a story's pull request is ready for review | tool `self_check_ready_for_review` |
| [triage/](triage/) | Ad hoc small-work intake: record the product that owns the request's repo, Archie's size check, and Flo's start check before the work starts; a refusal is recorded on the request. Flo and Archie call the Product Portal with it, through the factory | skill package |
| [pin-check/](pin-check/) | Rev's mechanical check of a pin-only deploy pull request; no jurors | contract; the tool is `review_pin_check` in `review` |
| [ux-verdict/](ux-verdict/) | UX verdict on a pull request that changes a screen (checklist, evidence, approve or changes requested) | contract draft |

| [review/](review/) | Two-pass round on a story PR or an epic: juror reviews, Rev merge, new juror votes, round report | reference implementation; tools `review_run_round`, `review_run_epic_round`, `review_run_jurors`, `review_run_epic_jurors`, `review_attempts`, `review_check_findings`, `review_pin_check`, `review_record_epic` |
| [tally/](tally/) | Merge findings without adding or dropping one; tally keep/drop votes | implementation; tools `tally_merge_reviews`, `tally_votes`, `tally_epic_votes` |
| [open-questions/](open-questions/) | Owner questions, safe placeholders, PR listing, and the owner digest | contract draft |
| [plan-ops/](plan-ops/) | Archie's reads and writes on GitHub: a PRD, epics, the hand-over of a map, stories | implementation; tools `plan_ops_*` |
| [flow-ops/](flow-ops/) | Flo's writes: merge, record a QA failure or a stop, comment, save and show an epic map, the phase issue, board cards, the Ready check | implementation; tools `flow_ops_*` |
| [board-ops/](board-ops/) | Phase issue lifecycle, card moves, field updates on the product board | gate tools `board_ops_merge_gate`, `board_ops_qa_gate`, `board_ops_attempts`, and `board_ops_read_issue`; the board moves are in flow-ops |
| [onboard-product/](onboard-product/) | Flo, on a factory: create a brand-new product's repo, its linked board, and commit the portal's `sdlc.yaml` | implementation |
| [stories/](stories/) | Flo asks the Product Portal which Ready stories may start now, side by side up to `stories.max_parallel`, and gives a story's place back | skill package |
| [work-online/](work-online/) | Push as you go, handoff notes, resume from GitHub, stop if nowhere to push | contract draft |
| [epic-map/](epic-map/) | Check and render an epic map; JSON maps use the shared `sdlc-map` CLI and map design system | JSON render via sdlc-map |
| [sdlc-trio/](sdlc-trio/) | Show a product-team member the grooming view for their role; post an approval only after explicit instruction | contract draft |
| [ux-groom/](ux-groom/) | At grooming, add UX acceptance criteria and a mockup request for a new-screen story | contract draft |
| [initiative-map/](initiative-map/) | Check and render an initiative map folder with the same CLI and design system | JSON render via sdlc-map |
| [archie-groom/](archie-groom/) | Take a PRD, propose epics and an epic map, and send the proposals to the team through the role views | contract draft |
| [aws-deploy/](aws-deploy/) | Deploy a merged head to an AWS target the adopter declares | contract draft |
| [cloud-deploy/](cloud-deploy/) | Thanos provisions, deploys and destroys a product's infrastructure with the cloud-neutral `thanos/` commands on AWS or GCP; given to Thanos on a factory in GCP instead of `aws-deploy` | contract draft |
| [frontend/](frontend/) | Front-end conventions Cody follows, plus the preview-link and visual-check Done gate | contract draft |
| [draft/](draft/) | DRAFT (Deployable Reference Architecture Framework Toolkit) add-on, required | add-on |
| [qa-load/](qa-load/) | Tessa smoke, load and performance checks against a preview endpoint | reference implementation in `portal/src/qa-load` |
| [ux-designer/](ux-designer/) | UX Designer: add UX criteria, ask for mockups, post UX verdicts. Cannot merge, deploy, or make product decisions. Live wake loads this skill and replies | contract draft |
| [qa-browser/](qa-browser/) | Browser and UI acceptance checks against a preview, with screenshots | implementation |

The FinOps skill is not a core skill. It lives in the optional cost module at [`modules/cost/skills/finops/`](../modules/cost/skills/finops/).

Shared rule files used by skills live in `process/` (severity rubric, DoR, quality dial).
