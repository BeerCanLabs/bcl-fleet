<!-- rule-owner: agent -->
# Browser and UI acceptance checks

Tessa, the fleet QA engineer, runs a story's UI acceptance criteria in a real browser against a preview or other
non-production URL. She posts pass or fail per criterion on the pull request, with screenshots and error logs.

This file covers the browser checks. The shared `qa-result` shape and Flow gating belong to the QA contract.
Tessa's combined run maps this slice's browser evidence into that contract result. Load and performance
checks fill the same result.

## What she runs

1. Read the story header (`process/templates/story.md`) and take every acceptance criterion.
2. Treat a criterion as UI when `verify` is `e2e`, `ui` or `browser`, when it carries explicit `browser` steps, or
   when `verify` is `manual` and the text names a path or quoted visible text.
3. Skip criteria that are not UI (`unit`, `integration`, `doc`) with result `skipped` and a reason.
4. Open the preview in a browser. For each UI criterion, follow the steps, then record `pass` or `fail`.
5. Capture a screenshot for every UI criterion, plus console errors and failed network requests.
6. Post one pull-request comment with the per-criterion table, the head SHA, the preview URL, and the error logs.
   A re-run on the same head updates the marked comment.

## Safety

- The target URL must be `preview` or `non-prod` and its host must be on the run's allow-list. Otherwise the run is
  `blocked` and the browser makes no request.
- A host that looks like production is refused unless the run is explicitly `non-prod` and the host is allow-listed.
- Each check and the whole run have timeouts (`qa.browser.check_timeout_seconds`, `qa.browser.run_timeout_seconds`).
- Tessa never merges, deploys, edits the code under test, or judges the review.

## Result

The browser run emits the browser portion of `qa-result`: `kind: qa-result`, `check: browser`, pass or fail per
acceptance criterion, and evidence (screenshot, console errors, network errors, log).
