# AWS CodeBuild CI

Standing CI for this repo. The project is `bcl-fleet-ci` in AWS account `566332862296`, region
`us-east-1`. A GitHub webhook starts a build on pull requests against `main` and on pushes to
`main`. Each build reports a commit status named **`test`**.

The build runs `npm install`, `npm test`, and `npm run typecheck` in `portal/`, in `installer/`, in `qa/`, and the fleet name and install tests in `fleet/`, and the Thanos provisioning tests in `thanos/` on Node 22.
The `qa/` package also installs Playwright Chromium for the browser-check tests. Costs nothing while idle.

This follows the same CloudFormation pattern as `BeerCanLabs/submind-aws` and
`BeerCanLabs/agentic-sdlc`. GitHub Actions is what those repos also use, but this repo's write
identity cannot create workflow files (the GitHub App lacks the `workflows` permission), so
CodeBuild is the check that gates PRs.

## One-time setup

All commands run in `us-east-1` with the `beercanlabs-deploy` profile. Reuse the existing
`agentic-sdlc-github` connection (the AWS Connector for GitHub is installed on the BeerCanLabs org):

`arn:aws:codeconnections:us-east-1:566332862296:connection/1f9d7c45-eb71-44d5-a4fa-d7479a4fb1fd`

```bash
aws cloudformation deploy --region us-east-1 \
  --stack-name bcl-fleet-ci \
  --template-file infra/codebuild-ci.yaml \
  --parameter-overrides \
    ConnectionArn=arn:aws:codeconnections:us-east-1:566332862296:connection/1f9d7c45-eb71-44d5-a4fa-d7479a4fb1fd \
  --capabilities CAPABILITY_NAMED_IAM
```

To start a build by hand on a branch or SHA:

```bash
BUILD_ID="$(aws codebuild start-build --region us-east-1 \
  --project-name bcl-fleet-ci \
  --source-version "$SHA_OR_REF" \
  --query build.id --output text)"
```
