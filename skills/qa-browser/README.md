# qa-browser

Tessa's browser checks: run a story's UI acceptance criteria against a preview and report pass or fail per criterion, with screenshots and error logs.

The portable contract is [skill.yaml](skill.yaml). The harness-neutral runner lives in [`qa/`](../../qa/). Process rules: [`process/qa-browser.md`](../../process/qa-browser.md).

This runner still emits the browser portion of the shared result (`kind: qa-result`, `check: browser`). Tessa's combined run maps that evidence into the contract `qa-result` (`schema: qa-result`) that Flo gates on.

Tessa never merges, deploys, edits the code under test, or judges the review.

The browser reaches only the hosts in `allowed_hosts`, and never a link-local or cloud metadata address. Set
`allow_private_network` to test a preview on this machine or a private network, and `production: false` for a host whose
name looks like production but is not. The environment a fleet admin recorded for the product needs no such statement. The rules are in [`process/qa-browser.md`](../../process/qa-browser.md).

## Against the environment Thanos deployed

For a product with an environment recorded for Thanos, Tessa does not take a preview URL by hand. She runs
`node qa/src/environment-cli.ts --product <product> --story <story.md> --repo <org/repo> --pr <n> --head-sha <sha>`,
which reads the deployment record Thanos wrote, runs these browser checks against the recorded URL with that host
allowed, and adds a database integration check ([docs/thanos-environments.md](../../docs/thanos-environments.md)
section 6). When no environment is recorded, the deploy failed, or the recorded or running commit is not the pull
request head, every criterion fails with the reason.
