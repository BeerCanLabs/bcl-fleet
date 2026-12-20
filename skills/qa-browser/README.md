# qa-browser

Tessa's browser checks: run a story's UI acceptance criteria against a preview and report pass or fail per criterion, with screenshots and error logs.

The portable contract is [skill.yaml](skill.yaml). The harness-neutral runner lives in [`qa/`](../../qa/). Process rules: [`process/qa-browser.md`](../../process/qa-browser.md).

This slice emits the browser portion of the shared `qa-result` (`kind: qa-result`, `check: browser`). Flow gating and the full result schema belong to the QA contract slice.

Tessa never merges, deploys, edits the code under test, or judges the review.
