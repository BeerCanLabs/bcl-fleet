# skills/

Portable skill definitions. Each skill is a contract, usable as an agent skill or exposed as an MCP tool:
id, version, inputs (JSON Schema), outputs (JSON Schema), errors, side effects, and what it needs from `access/`.
A skill never names a harness and never holds a credential.

See [SKILL_SPEC.md](SKILL_SPEC.md) for the format.

| Skill | Purpose | Status |
|---|---|---|
| [review/](review/) | Juror review of one PR diff (independent findings) and Rev's synthesis | contract draft |
| [ux-verdict/](ux-verdict/) | UX verdict on a pull request that changes a screen (checklist, evidence, approve or changes requested) | contract draft |
| [tally/](tally/) | Dedupe and decide findings across jurors; produce the verdict record | contract draft |
| [board-ops/](board-ops/) | Phase issue lifecycle, card moves, field updates on the product board | contract draft |
| [epic-map/](epic-map/) | Check and render an epic map data file; propose it for product-team approval | contract draft |
| [ux-groom/](ux-groom/) | At grooming, add UX acceptance criteria and a mockup request for a new-screen story | contract draft |
| [aws-deploy/](aws-deploy/) | Deploy a merged head to an AWS target the adopter declares | contract draft |
| [draft/](draft/) | DRAFT (Deployable Reference Architecture Framework) integration | open question |
| [ux-designer/](ux-designer/) | UX Designer: add UX criteria, ask for mockups, post UX verdicts. Cannot merge, deploy, or make product decisions. Live wake loads this skill and replies | contract draft |

Shared rule files used by skills live in `process/` (severity rubric, DoR, quality dial).
