# qa/ — Tessa browser checks and combined QA run

Reference runner for [`skills/qa-browser`](../skills/qa-browser/) and Tessa's combined run
([`skills/qa`](../skills/qa/)). Harness-neutral TypeScript on Node 22.18+.
The combined run reads a Ready story, runs browser checks and load checks against a preview, and
returns one contract `qa-result` that Flo gates on.

```
npm install
node src/setup.ts                 # installs the Playwright Chromium browser and checks it launches (setup step)
npm test
npm run typecheck
node src/preview.ts fixtures/preview 4173
node src/cli.ts --story fixtures/story-pass.md --target-url http://127.0.0.1:4173 \
  --allowed-hosts 127.0.0.1 --repo BeerCanLabs/bcl-fleet --pr 51 \
  --head-sha 0000000000000000000000000000000000000000 --out /tmp/qa-browser --allow-private-network
node src/demo.ts /tmp/tessa-demo   # install Tessa on a factory double and gate a story
```

`--post` updates the marked pull-request comment when `GITHUB_TOKEN` or `GH_TOKEN` is in the environment.
The token is never written or logged.

The browser reaches only `--allowed-hosts`; see [`process/qa-browser.md`](../process/qa-browser.md), "Safety".
`--allow-private-network` is for a preview on this machine or a private network. `--production false` states that a
host whose name looks like production is not; `--production true` refuses the run.

| Area | File |
|---|---|
| Story criteria and derived browser steps | `src/story.ts` |
| Preview allow-list and production refusal | `src/allowlist.ts` |
| Refused address ranges, and requests made outside the browser | `src/network.ts` |
| The filtering proxy and the browser launched behind it | `src/guard.ts` |
| Playwright runner, screenshots, console and network logs | `src/runner.ts` |
| Pull-request evidence comment | `src/comment.ts`, `src/github.ts` |
| Fixture preview and stories | `fixtures/` |


## Test the environment Thanos deployed

Tessa reads the deployment record Thanos wrote for a product's test environment and runs her browser checks
and a database integration check against it ([docs/thanos-environments.md](../docs/thanos-environments.md), #111):

```
node src/setup.ts --state-dir <dir>
node src/environment-cli.ts --product notes --story fixtures/story-notes.md --repo BeerCanLabs/bcl-fleet \
  --pr 1 --head-sha <40 hex> --state-dir <dir> --out /tmp/tessa-env
```

Around the checks she refreshes the deployment record and releases the pull request's turn in the environment
(`src/thanos.ts`). If no test environment is recorded, the last deploy failed, or the environment runs a different commit than the
pull request head, every criterion fails with the reason. `--post` is not used by this command; it writes
`qa-result.json` and `comment.md`.
