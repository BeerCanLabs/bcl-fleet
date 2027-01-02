<!-- rule-owner: agent -->
<!-- rule-for: flow, cody, rev, tessa, thanos -->
# Definition of Done

A story is Done only when **all** of the items that apply hold. Flo checks them after merge (and after deploy, when
the product deploys); any failure reopens the story.

The question is whether the product **has a deploy environment at all**, not whether it skips a step.

- **If the product deploys** (`deploy.enabled`, default `true`): Done includes deployed to its **configured
  environment** (`deploy.environment`, v1 default `devspace`) with the story's smoke check (from its testability
  lens) passing against that environment.
- **If the product does not deploy** (`deploy.enabled: false`): Done ends at merged with green CI, plus the remaining
  items below. The demo records that the product does not deploy.

v1 assumes DevSpace as the deploy environment. **Promotion from a lower environment to an upper environment is a
future capability, explicitly out of v1.** The configured environment is the product's first runtime
environment. Promotion beyond it, and any human gate in CD, belongs to the adopting company's branch
protection and CD pipeline; the fleet never pauses a merge or a deploy to wait for a human approval
([workflow.md](workflow.md#principle-the-fleet-checks-intent-it-does-not-gate-runtime-environments)).

1. **Criteria met.** Every acceptance criterion is met and evidenced on the PR (test name, CI link, screenshot or
   doc link), one piece of evidence per criterion.
2. **Quality gate passed** on the merged head SHA ([quality-dial.md](quality-dial.md)). A pin-only deploy pull
   request passes on Rev's pin check ([pin-pull-requests.md](pin-pull-requests.md)). Kept nits are notes, not
   blockers. Open owner questions do not keep a story from Done; they stay on the digest for a person
   ([review-loop.md](review-loop.md)).
3. **CI green** on the PR head that merged, and the default branch is not red after the merge.
4. **Merged** by Flo at the reviewed head SHA.
5. **Deployed** (only if `deploy.enabled`). The merge deployed to `deploy.environment`, and the smoke check passed
   there. A failed deploy or smoke check means the story is not Done: Flo reopens it, and Cody repairs it in a new pull
   request that closes the same story.
6. **Docs updated** where behavior changed (user docs, runbook, or API reference).
7. **No secret** in the diff, PR text, comments, logs or memory (secrets scan green). See [secrets-rule.md](secrets-rule.md).
8. **Closed and shown.** The story is closed by the merge and shown in its slice's demo ([phases.md](phases.md#when-a-demo-is-green)).
9. **Tracked online.** The story's board card is in Done, and the issue and pull request say what is done, what
   is next and where the branch is ([work-online.md](work-online.md)).
10. **Front-end evidence** (only when the story's `layer` is `frontend`). The page has a test that runs it. When the product
   deploys, Tessa's browser check of the deployed page passed. See [frontend.md](frontend.md#front-end-stories-ready-and-done).

## What a product that deploys looks like
<!-- rule-for: flow, archie, cody, rev, tessa, thanos -->

Thanos's deploy job builds and starts the product the same way every time. A product with `deploy.enabled` therefore has, on its
default branch, from its first deployable story on:

- **A `Dockerfile` at the root of the repo** that builds the whole product. Its base image is pinned to an exact version.
- **A server that listens on port 8080**, on every address (`0.0.0.0`).
- **`GET /health`**, which answers 200 with JSON: `status` is `ok`, and `sha` is the commit that runs, from the variable
  `BUILD_SHA`. `database` is `reachable`, only when the database answered; when it does not answer, the status code is 503.
  Every environment Thanos makes has a database, and a deploy whose health check does not say this counts as failed.
- **Its database connection from `DB_HOST`, `DB_PORT` (5432 when it is not set), `DB_NAME`, `DB_USER` and `DB_PASSWORD`.**
  `DB_HOST` can be a folder with a socket file instead of a host name. The product makes the tables it needs itself.

Archie puts these in the acceptance criteria of the first story of a new product that deploys. That story comes before the
others: they need it. Which part of the deploy uses each one is in [thanos-environments.md](../docs/thanos-environments.md).

### What a deployed product needs is never removed
<!-- rule-for: cody -->

Cody never removes any of the above, and never moves it to another story, also when a review finding asks for it. He
answers that finding with this rule, in the pull request, and keeps what the deploy needs. How each one is made can be
changed like any other code.

### Tests that need the database
<!-- rule-for: cody, rev -->

The check `test` of a repo that the fleet made has an empty PostgreSQL, and sets `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`
and `DB_PASSWORD` for it. A test for a criterion with `verify: integration` that touches the database uses that database, and never
mocks it or the code that talks to it.

- **It makes what it needs and cleans up after itself**: it creates the tables the way the product does, and removes its
  rows or its own schema at the end, also when it failed. Tests can run at the same time and more than once.
- **Where `DB_HOST` is not set**, as in Cody's workspace, which has no database of its own, these tests are skipped with a message that
  says so: "skipped: DB_HOST is not set, the check `test` runs this". Every other test still runs there.
- **Where the repo's own test workflow gives no database**, as in a repo with an earlier starter workflow, they are skipped in CI too.
  Cody does not change workflow files. He says it once in the pull request, and that somebody who may can add one. For Rev this is no
  blocker and sends nothing back. A workflow that gives one under other names, such as `DATABASE_URL`, gives one: the tests use that.
- **Where the workflow gives one and it does not answer, they fail**: a test that only looks whether `DB_HOST` is set does that by itself.
