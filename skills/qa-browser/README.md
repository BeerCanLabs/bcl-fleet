# qa-browser

Tessa's browser checks: run a story's UI acceptance criteria against a preview and report pass or fail per criterion, with screenshots and error logs.

The portable contract is [skill.yaml](skill.yaml). The harness-neutral runner lives in [`qa/`](../../qa/). Process rules: [`process/qa-browser.md`](../../process/qa-browser.md).

This runner still emits the browser portion of the shared result (`kind: qa-result`, `check: browser`). Tessa's combined run maps that evidence into the contract `qa-result` (`schema: qa-result`) that Flow gates on.

Tessa never merges, deploys, edits the code under test, or judges the review.
