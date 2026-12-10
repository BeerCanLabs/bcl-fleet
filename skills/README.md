# skills/

Portable skill definitions. Each skill is a contract, usable as an agent skill or exposed as an MCP tool:
id, version, inputs (JSON Schema), outputs (JSON Schema), errors, side effects, and what it needs from `access/`.
A skill never names a harness and never holds a credential.

See [SKILL_SPEC.md](SKILL_SPEC.md) for the format.

| Skill | Purpose | Status |
|---|---|---|
| [review/](review/) | Juror review of one PR diff (independent findings) and Rev's synthesis | contract draft |
| [tally/](tally/) | Dedupe and decide findings across jurors; produce the verdict record | contract draft |
| [board-ops/](board-ops/) | Sprint issue lifecycle, card moves, field updates on the product board | contract draft |
| [epic-map/](epic-map/) | Group an epic's stories into demonstrable slices, size in minimum sprints, and render the visual slice map (Archie) | contract draft |
| [aws-deploy/](aws-deploy/) | Deploy a merged head to an AWS target the adopter declares | contract draft |
| [draft/](draft/) | DRAFT (Deployable Reference Architecture Framework) integration | open question |

Shared rule files used by skills live in `process/` (severity rubric, DoR, quality dial).
