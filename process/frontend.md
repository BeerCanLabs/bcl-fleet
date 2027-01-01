<!-- rule-owner: agent -->
<!-- rule-for: cody -->
# Front-end work
<!-- rule-for: flow, cody -->

Cody is one coder. Front-end stories and back-end stories are the same role, the same identity, and the same
delivery loop. This file is the front-end skill pack Cody follows, the layer tags that keep API work ahead of
UI work, and the extra Done checks a front-end story must meet.

A second coder is out of scope. Split only if front-end work later needs a separate toolchain or runtime, or
reviews show a consistent quality gap on one layer. Until then, Flo assigns every Ready story to Cody.

## Conventions Cody follows

When a story's `layer` is `frontend`, Cody applies these conventions. A product may name its own component
library in the story or the product docs; the structure below still holds.

### Component structure

- One component, one job. A screen is a composition of smaller components, not one file that owns layout,
  data fetching, and every state.
- Shared primitives live in one place (for example a `components/ui` folder in the shadcn/ui pattern:
  unstyled or lightly styled building blocks, then product components that compose them). Cody reuses an
  existing primitive before adding a new one.
- Props are explicit. A component does not reach into unrelated global state.
- Loading, empty, error, and success states are part of the component, not afterthoughts. The Design / UX
  lens names which of those states the story changes.
- Styling follows the product's existing tokens and layout. Cody does not invent a second visual system.

### Accessibility
<!-- rule-for: archie, cody, rev, ux-designer -->

Every user-facing change meets these checks, unless the story's Design / UX lens records a narrower scope
that a signer accepted:

- Semantic HTML first (`button`, `a`, `label`, headings in order). A clickable `div` is a defect.
- Every control has an accessible name. Images that convey meaning have text alternatives.
- Keyboard: every action works without a pointer; focus is visible; tab order follows the page.
- Color is not the only signal. Text and controls meet WCAG 2.2 AA contrast.
- Status changes that matter (errors, saved, loading) are announced in text a screen reader can reach.
- Forms name the field, the error, and how to fix it.

The Design / UX lens on a front-end story names the accessibility bar (default: WCAG 2.2 AA) and any
exception.

### Preview deploys
<!-- rule-for: cody, rev, tessa -->

**If the product deploys** (`deploy.enabled`), no preview is needed. Tessa checks the page in a real browser where it is
deployed, after the merge ([qa-browser.md](qa-browser.md)), and a failed check goes back to Cody. What the pull request needs
is in "Ready and Done" below.

**If the product does not deploy**, a front-end story is reviewed against a **preview** of that PR head, not only against the diff:

- The product (or its adopter) declares how previews are built: the host, the URL shape, and who can open
  it. This repo does not name a vendor. Examples an adopter might use: a pull-request preview on the
  product's static host, a preview environment, or a local browser run when the product has no preview
  host yet.
- Cody puts the preview link in the pull request body, on its own line: `Preview: https://…`.
- If the product has no preview host, the pull request still carries a link a reviewer can open: a
  recorded browser run, a hosted screenshot set, or a documented local URL the harness can serve. The
  link is required either way.
- Secrets never go in the preview URL, the PR body, or screenshots ([secrets-rule.md](secrets-rule.md)).

## Layer tags and dependency order
<!-- rule-for: flow, archie, cody -->

Every story carries `layer`: `frontend` or `backend`. Work that is neither UI nor an API (docs, process,
a job) is `backend` unless it changes what a person sees in a browser.

Every story also carries `api_contract`:

| `api_contract.role` | Meaning |
|---|---|
| `defines` | This story writes or changes the API contract (routes, payloads, errors). `name` is required. |
| `consumes` | This story calls a contract another story defines. `name` and `defined_by` (`#n`) are required, and `defined_by` is listed in `dependencies`. |
| `none` | This story neither defines nor consumes an API contract. |

**API contract first.** A front-end story that consumes a contract depends on the back-end story that
defines it. Flo does not assign the front-end story until that dependency is done or explicitly stubbed
(Definition of Ready, dependencies). The contract story is `backend` with `role: defines`. The UI story
is `frontend` with `role: consumes`.

**Independent stories run in parallel.** Two stories with no dependency between them, including a
front-end story and an unrelated back-end story, do not wait on each other. Layer tags do not invent a
global "all backend before all frontend" order. Only a recorded dependency does. Slices that the epic
map marks independent stay independent ([epic-map.md](epic-map.md)).

Archie (or whoever breaks work down) splits a mixed feature into at least two stories when both the
contract and the UI can be accepted on their own: first the contract, then the UI that consumes it.

## Front-end stories: Ready and Done
<!-- rule-for: flow, archie, cody, rev -->

On top of the usual Definition of Ready, a `frontend` story:

- has at least one acceptance criterion whose `verify` is `visual`, `e2e`, or `manual` (a visual or
  browser check);
- names accessibility in the Design / UX lens;
- names the visual or browser check in the Testability lens, and where it runs: where the product is deployed, or on the preview.

On top of the usual Definition of Done, a `frontend` story is Done only when:

1. **A test in the pull request proves what the page does, with the product's usual test command.** It loads the page, runs the
   page's own script with data, and looks at what a person would see, for example with `jsdom`. A test that only reads the
   page's source text proves nothing about it. Cody installs no browser for this.
2. **The page was checked in a real browser.**
   - The product deploys: Tessa does it where the story is deployed, after the merge. So nobody asks for a browser run, a
     screenshot or a preview link on the pull request, and a review finding that asks for one does not count.
   - The product does not deploy: the check ran against the PR head (a browser test, a screenshot review or a recorded
     manual pass), and the PR body links it and the preview (`Preview: https://…`). Flo does not treat the story as
     Done without them. The reference checker is `portal/src/dor/frontend.ts`.

## Helpers, still one coder

Cody may start helpers inside one story for separable work (for example the page's tests alongside the page).
Helpers do not open their own pull requests, do not become a second coder, and do not change the rule
that one story is one PR by Cody.
