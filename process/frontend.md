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

### Who checks the page in a browser
<!-- rule-for: cody, rev, tessa -->

- **The product deploys** (`deploy.enabled`): Tessa opens the page in a real browser where the story is deployed, after the
  merge ([qa-browser.md](qa-browser.md)). A failed check goes back to Cody.
- **The product does not deploy:** the team sees the page in the demo ([phases.md](phases.md#when-a-demo-is-green)).

Either way the pull request needs the test of "Ready and Done" below, and nobody asks for a browser run, a screenshot or a
preview link on it. Cody may add one; a preview link never holds a secret ([secrets-rule.md](secrets-rule.md)).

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
<!-- rule-for: flow, archie, cody, rev, tessa -->

On top of the usual Definition of Ready, a `frontend` story:

- has at least one acceptance criterion whose `verify` is `visual`, `e2e`, or `manual` (a visual or
  browser check);
- names accessibility in the Design / UX lens;
- names the visual or browser check in the Testability lens, and where it runs: where the product is deployed, or in the demo.
- has one such criterion for what the page shows right after it is opened, without a click, a sign-in or special data: `verify`
  is `e2e` or `visual`, `when` has the page's path, and `then` has in double quotes the words a person then sees. Tessa opens
  that path and looks for exactly those words. What appears after an action, or needs data, is `integration`: the page's test proves it.

On top of the usual Definition of Done, a `frontend` story is Done only when:

1. **A test in the pull request proves what the page does, with the product's usual test command.** It loads the page, runs the
   page's own script with data, and looks at what a person would see, for example with `jsdom`. A test that only reads the
   page's source text proves nothing about it. Cody installs no browser for this.
2. **Tessa's browser check passed** where the story is deployed, when the product deploys.

A review finding that asks for a browser run, a screenshot or a preview link on the pull request does not count.

## Helpers, still one coder

Cody may start helpers inside one story for separable work (for example the page's tests alongside the page).
Helpers do not open their own pull requests, do not become a second coder, and do not change the rule
that one story is one PR by Cody.
