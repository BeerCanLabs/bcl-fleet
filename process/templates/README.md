# DoR templates

Templates a product picks in the portal (`dor.template`). Each is Markdown with a **YAML front matter header**
that Flow and Cody parse; the Markdown body is for people. The header must match its JSON Schema.

| Template | Header schema | Example |
|---|---|---|
| [story.md](story.md) | [story.schema.json](story.schema.json) | [examples/story.example.md](examples/story.example.md) |
| [epic.md](epic.md) | [epic.schema.json](epic.schema.json) | [examples/epic.example.md](examples/epic.example.md) |
| [sprint.md](sprint.md) | (none yet) | |

## How a story is checked

1. **Structure:** the header validates against the schema (all fields, five lenses, every acceptance criterion has
   given / when / then / verify).
2. **Quality of criteria:** each `then` must describe something observable; vague words ("works", "properly",
   "fast", "user-friendly", "etc.") without a measurable value are rejected.
3. **Signers:** every lens is covered by a signature from a role the product's `dor.signers` configuration requires,
   on the current `version`, with enough signers per role (`min`).

A reference checker lives in the portal package (`portal/src/dor/validate.ts`, CLI:
`node portal/src/dor/cli.ts <story.md> [product-config.yaml]`). Any harness may reimplement it; these rules and the
schema are the contract.
