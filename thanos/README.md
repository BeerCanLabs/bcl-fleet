# thanos/ — Thanos provisioning and test-environment deploys

Thanos creates the cloud infrastructure a product needs in its recorded environment, deploys builds through
CI/CD, and records the test environment URL that Tessa tests. Design: [`docs/thanos-environments.md`](../docs/thanos-environments.md)
(#108, #111).

```
node thanos/cli.ts env set --product notes --cloud local --environment test      # or --cloud aws|gcp --account ... --region ... --credential-ref ...
node thanos/cli.ts check --product notes          # is the credential reference reachable?
node thanos/cli.ts plan --product notes           # dry run: what would be created; creates nothing
node thanos/cli.ts apply --product notes          # create (aws/gcp also need --allow-real-cloud)
node thanos/cli.ts deploy --product notes --sha <40 hex> --build-dir thanos/sample-product
node thanos/cli.ts deployment --product notes     # the recorded test environment
node thanos/cli.ts cicd --product notes           # CodeBuild build spec (AWS) or cloudbuild.yaml (GCP)
node thanos/cli.ts readiness --product notes      # honest Thanos and Tessa readiness
node thanos/cli.ts destroy --product notes
node --test thanos/test/*.test.ts
```

State lives in `--state-dir` (or `BCL_FLEET_STATE_DIR`, default `.bcl-fleet-state/`). Records hold credential
references only, never secret values. `thanos/sample-product/` is a small database-backed notes website used to
test Thanos and Tessa on the local cloud fake.
