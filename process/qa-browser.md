<!-- rule-owner: agent -->
<!-- rule-for: tessa -->
# Browser and UI acceptance checks

Tessa, the fleet QA engineer, runs a story's UI acceptance criteria in a real browser against a preview or other
non-production URL. She posts pass or fail per criterion on the pull request, with screenshots and error logs.

This file covers the browser checks. The shared `qa-result` shape and Flo gating belong to the QA contract.
Tessa's combined run maps this slice's browser evidence into that contract result. Load and performance
checks fill the same result.

## What she runs

1. Read the story header (`process/templates/story.md`) and take every acceptance criterion.
2. Treat a criterion as UI when `verify` is `e2e`, `visual`, `ui` or `browser`, when it carries explicit `browser` steps, or
   when `verify` is `manual` and the text names a path or quoted visible text.
3. Skip criteria that are not UI (`unit`, `integration`, `doc`) with result `skipped` and a reason.
4. Open the page in a browser. For each UI criterion, follow its `browser` steps, or without them open its path and look for its
   quoted words, then record `pass` or `fail`. What needs an action and has no `browser` steps is only opened.
5. Capture a screenshot for every UI criterion, plus console errors and failed network requests.
6. Post one pull-request comment with the per-criterion table, the head SHA, the preview URL, and the error logs.
   A re-run on the same head updates the marked comment.

## Safety
<!-- rule-owner: dale -->

- The target URL must be `preview` or `non-prod` and its host must be on the run's allow-list. Otherwise the run is
  `blocked` and the browser makes no request.
- The browser reaches only hosts on the allow-list. Every other request is refused **before it is sent**: pages,
  scripts, images, fetches, redirects at every hop, popups, downloads, WebSockets and service workers. The refusal is
  listed with the criterion's network errors (method and origin only). A page that loads something from another host,
  a font or a script for example, needs that host on the list.
- A criterion whose page navigates to a host off the list fails, a download link to one included.
- Link-local, cloud metadata and reserved addresses are always refused, whatever the list says and whatever name leads
  to them. Loopback and private addresses are refused unless the run sets `allow_private_network` (command line:
  `--allow-private-network`) to test something on this machine or a private network.
- `production` is stated apart from `target_kind`. A host whose name looks like production is refused unless the run
  states `production: false`; `production: true` refuses the target whatever its name. The `non-prod` label alone does
  not permit a production-looking host.
- The environment run tests the environment a fleet admin recorded for the product, so its address is accepted whatever its
  name, in the browser checks and the database check (decided by Dale Sackrider, December 28, 2026). `production: true` still
  refuses it. Another environment, a preview included, and an address from anywhere else keep the rule above. A load test
  accepts a production-looking host only when it is on the run's allow-list.
- The environment run's database check writes a record, and applies these same rules before requesting anything.
- Each check and the whole run have timeouts (`qa.browser.check_timeout_seconds`, `qa.browser.run_timeout_seconds`).
  Each GitHub call has its own timeout.
- Tessa never merges, deploys, edits the code under test, or judges the review.

The browser connects through a filtering proxy that runs with it (`qa/src/guard.ts`); it does not use an outbound
proxy from the environment, so the preview must be reachable directly.

## Result

The browser run emits the browser portion of `qa-result`: `kind: qa-result`, `check: browser`, pass or fail per
acceptance criterion, and evidence (screenshot, console errors, network errors, log).
