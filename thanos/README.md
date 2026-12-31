# thanos/ — Thanos provisioning and test-environment deploys

Thanos creates the cloud infrastructure a product needs in its recorded environment, deploys builds through
CI/CD, and records the test environment URL that Tessa tests. Design: [`docs/thanos-environments.md`](../docs/thanos-environments.md)
(#108, #111).

```
node thanos/cli.ts env set --product notes --cloud local --environment test      # or --cloud aws|gcp --account ... --region ... --credential-ref ...
node thanos/cli.ts env set ... --protect-data --domain notes.example.com --hosted-zone <id>   # deletion protection, backups and, on AWS, HTTPS only; off by default
node thanos/cli.ts switch show --product notes    # may Thanos create and deploy? only a fleet admin changes it, in fleet setup
node thanos/cli.ts switch push --product notes    # copies that answer to the CI/CD job
node thanos/cli.ts check --product notes          # is the credential reference reachable?
node thanos/cli.ts plan --product notes           # dry run: what would be created; creates nothing
node thanos/cli.ts apply --product notes          # create (aws/gcp also need --allow-real-cloud, which Thanos passes himself)
node thanos/cli.ts deploy --product notes --sha <40 hex> --build-dir thanos/sample-product
node thanos/cli.ts deployment --product notes     # the recorded test environment
node thanos/cli.ts turn show --product notes      # which version has the test environment
node thanos/cli.ts turn release --product notes --pr 7 --sha <40 hex>   # QA has finished with it
node thanos/cli.ts preview config --product notes --enable   # an environment per pull request; off by default
node thanos/cli.ts preview up --product notes --pr 7 --sha <40 hex> --build-dir thanos/sample-product
node thanos/cli.ts preview sync --product notes --repo <owner/repo>   # AWS and Google Cloud: a preview for each open pull request, none for closed ones
node thanos/cli.ts preview sweep --product notes  # remove previews past their age
node thanos/cli.ts cicd --product notes           # CodeBuild build and deploy specs (AWS) or cloudbuild.yaml (GCP)
node thanos/cli.ts cicd --product notes --create [--repo <owner/repo>] [--allow-real-cloud]   # create the CI/CD job and its permissions
node thanos/cli.ts cicd --product notes --create ... --wake-url <factory> --wake-agent <thanos id> --wake-secret <secret>   # a failed deploy starts Thanos
node thanos/cli.ts cicd --product notes --status  # does the CI/CD job exist?
node thanos/cli.ts deploy --product notes --sha <40 hex> --build-dir thanos/sample-product --pr 7 --repo <owner/repo>   # also posts the deploy record on the pull request
node thanos/cli.ts readiness --product notes      # honest Thanos and Tessa readiness
node thanos/cli.ts destroy --product notes        # waits until everything is gone, then clears the records
node --test thanos/test/*.test.ts
portal/node_modules/.bin/tsc -p thanos/tsconfig.json   # type check; needs npm install --prefix portal first
```

On Google Cloud, with previews on, `cicd --create` makes a job that builds every branch of the repository at each push; a pull request
from a fork is not built. On AWS pull requests are built, and one from a fork waits for a comment by a maintainer.

On AWS and Google Cloud, `apply`, `deploy`, `preview up` and `cicd --create` refuse until a fleet admin has answered yes to
"Let Thanos create and deploy" in fleet setup and the product's deploys are on (section 3 of the design).

In an agent's run on a factory the Product Portal keeps the state (section 2 of the design, "On a factory"). Anywhere else:

State lives in `--state-dir` (or `BCL_FLEET_STATE_DIR`, default `.bcl-fleet-state/`). Records hold credential
references only, never secret values. `thanos/sample-product/` is a small notes website backed by PostgreSQL, with a `Dockerfile` for the cloud
hosting, used to test Thanos and Tessa. The local cloud fake uses PostgreSQL too, so the PostgreSQL server
programs must be installed on the machine (or `BCL_PG_BIN` set to their directory).
