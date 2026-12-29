# DoR templates

Templates a product picks in the portal (`dor.template`). Each is Markdown with a **YAML front matter header**
that Flo and Cody parse; the Markdown body is for people. The header must match its JSON Schema.

| Template | Header schema | Example |
|---|---|---|
| [story.md](story.md) | [story.schema.json](story.schema.json) | [examples/story.example.md](examples/story.example.md) (front end), [examples/story-backend.example.md](examples/story-backend.example.md) (API contract) |
| [epic.md](epic.md) | [epic.schema.json](epic.schema.json) | [examples/epic.example.md](examples/epic.example.md) |
| [epic-map.yaml](epic-map.yaml) | [epic-map.schema.json](epic-map.schema.json) | [examples/epic-map-986.yaml](examples/epic-map-986.yaml) (with generated [.svg](examples/epic-map-986.svg) and [.md](examples/epic-map-986.md)) |
| [prd.md](prd.md) | [prd.schema.json](prd.schema.json) | [examples/prd.example.md](examples/prd.example.md) |
| [phase.md](phase.md) | (none yet) | |
| [handoff.md](handoff.md) | (none; three plain lines on the issue or pull request) | |

## How a story is checked

1. **Structure:** the header validates against the schema (all fields, five lenses, every acceptance criterion has
   given / when / then / verify, `layer` is `frontend` or `backend`, and `api_contract` is present).
2. **Quality of criteria:** each `then` must describe something observable; vague words ("works", "properly",
   "fast", "user-friendly", "etc.") without a measurable value are rejected.
3. **Signers:** every lens is covered by a signature from a role the product's `dor.signers` configuration requires,
   on the current `version`, with enough signers per role (`min`). A story of an [approved intent map](../definition-of-ready.md#stories-of-an-approved-intent-map) needs none.
4. **Epic gate:** the story's epic uses the epic template with an outcome, its current text has a clean two-pass
   review from Rev, its epic map passes the epic-map validator and is approved at its current version, and the story
   is in a slice of that map ([definition-of-ready.md](../definition-of-ready.md#the-epic-gate)).
   With a map approved in the Product Portal (`epic-map-v3`), the story also names that map and its demo
   (`map`, `demo`); see [flow-handoff.md](../../docs/flow-handoff.md#stories-of-an-approved-intent-map).
5. **DRAFT add-on (optional):** when fleet setup turned the DRAFT add-on on, the epic also records the architecture
   check against DRAFT, with gaps listed. When the add-on is off, this check is absent.

A reference checker lives in the portal package (`portal/src/dor/validate.ts`, CLI:
`node portal/src/dor/cli.ts <story.md> [product-config.yaml] --epic <epic.md> --map <epic-map.yaml> --map-label <epic-map:approved|epic-map:proposed|none> --map-approved-version <n>`;
the epic map checker and renderer: `node portal/src/epicmap/cli.ts <check|render> <epic-map.yaml>`). Any harness may reimplement it; these rules and the
schema are the contract.
