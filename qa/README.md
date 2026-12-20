# qa/ — browser and UI acceptance checks

Reference runner for [`skills/qa-browser`](../skills/qa-browser/). Harness-neutral TypeScript on Node 22.18+.
Runs a story's UI acceptance criteria against a preview URL in a real browser and writes pass or fail per
criterion, with screenshots and error logs.

```
npm install
npx playwright install chromium   # or set QA_BROWSER_PATH to a Chrome/Chromium binary
npm test
npm run typecheck
node src/preview.ts fixtures/preview 4173
node src/cli.ts --story fixtures/story-pass.md --target-url http://127.0.0.1:4173 \
  --allowed-hosts 127.0.0.1 --repo BeerCanLabs/bcl-fleet --pr 51 \
  --head-sha 0000000000000000000000000000000000000000 --out /tmp/qa-browser
```

`--post` updates the marked pull-request comment when `GITHUB_TOKEN` or `GH_TOKEN` is in the environment.
The token is never written or logged.

| Area | File |
|---|---|
| Story criteria and derived browser steps | `src/story.ts` |
| Preview allow-list and production refusal | `src/allowlist.ts` |
| Playwright runner, screenshots, console and network logs | `src/runner.ts` |
| Pull-request evidence comment | `src/comment.ts`, `src/github.ts` |
| Fixture preview and stories | `fixtures/` |

