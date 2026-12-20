# skills/

Portable skill definitions. Each skill is a contract, usable as an agent skill or exposed as an MCP tool:
id, version, inputs (JSON Schema), outputs (JSON Schema), errors, side effects, and what it needs from `access/`.
A skill never names a harness and never holds a credential.

See [SKILL_SPEC.md](SKILL_SPEC.md) for the format.

| Skill | Purpose | Status |
|---|---|---|
| [review/](review/) | Juror review of one PR diff (independent findings) and Rev's synthesis | contract draft |
| [tally/](tally/) | Dedupe and decide findings across jurors; produce the verdict record | contract draft |
| [board-ops/](board-ops/) | Phase issue lifecycle, card moves, field updates on the product board | contract draft |
| [epic-map/](epic-map/) | Check and render an epic map; JSON maps use the shared `sdlc-map` CLI and map design system | JSON render via sdlc-map |
| [initiative-map/](initiative-map/) | Check and render an initiative map folder with the same CLI and design system | JSON render via sdlc-map |
| [sdlc-trio/](sdlc-trio/) | Show a product-team member the grooming view for their role; post an approval only after explicit instruction | contract draft |
| [archie-groom/](archie-groom/) | Take a PRD, propose epics and an epic map, and send the proposals to the team through the role views | contract draft |
| [aws-deploy/](aws-deploy/) | Deploy a merged head to an AWS target the adopter declares | contract draft |
| [draft/](draft/) | DRAFT (Deployable Reference Architecture Framework) integration | open question |

Shared rule files used by skills live in `process/` (severity rubric, DoR, quality dial).
