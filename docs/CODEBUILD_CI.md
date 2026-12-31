# AWS CodeBuild CI

Standing CI for this repo. The project is `bcl-fleet-ci` in AWS account `566332862296`, region
`us-east-1`. A GitHub webhook starts a build on pull requests against `main` and on pushes to
`main`. Each build reports a commit status named **`test`**.

Each build, on Node 22:

1. scans the history and working tree for secrets (`scripts/ci/secret-scan.sh`, gitleaks pinned by version and checksum);
2. installs `portal/`, `installer/` and `qa/` dependencies with `npm ci`, and Playwright Chromium;
3. audits every committed lockfile (`scripts/ci/audit.sh`, fails on high or critical) and, at the same time, scans the
   code, the cloud templates and the base images (`scripts/ci/scan.sh`, below);
4. runs every test suite and type check with `scripts/ci/test.mjs`.

The buildspec is inline in the template, and it calls scripts from the branch under test. A branch cut before those
scripts existed fails with a message saying to merge `main` into it. Costs nothing while idle.

## Run the same checks locally

```bash
npm run deps                      # npm ci in portal/, installer/ and qa/
bash scripts/ci/secret-scan.sh    # needs the full git history
bash scripts/ci/audit.sh          # also runs the scans
bash scripts/ci/scan.sh code      # one scan: code, templates or images
npm test                          # every suite and type check, in parallel
node scripts/ci/test.mjs qa       # one suite: portal, skills-node, fleet, installer, qa, thanos, ci, python, typecheck
```

`npm test` needs Node 22.18+, Python 3.10+, Playwright Chromium (`node qa/src/setup.ts`) and the PostgreSQL server programs.
It runs 1.5 jobs per CPU; set `CI_JOBS` to change that. Each job is one test file, one Python skill or one type check, so
the limit covers all suites together. A test file that no suite picks up fails the run, so a new folder of tests is added
to the script rather than silently skipped. Started as root, as CodeBuild does, the script runs the tests in a copy of the
repository as an unprivileged user, because PostgreSQL refuses to run as root and some portal tests skip themselves as
root.

The npm cache, the Playwright browser and the scanner download are kept in a CodeBuild local cache. It is best effort: a
build on a new host starts empty.

**No test reaches the network.** A connection from a test file to another machine is refused at once, and the file fails with
the address, even when the code under test carries on without an answer: a slow GitHub must not decide a build. Give the test a
stand-in. For the lookup of the newest intent map, import `fleet/test/no-lookup.ts`. `scripts/ci/no-network.mjs` does this for
Node and `scripts/ci/no-network-git` for git. Python, browsers and programs started without `NODE_OPTIONS` are not covered. Two kinds of test do use the network:

- the tests of the scans, which download their rules and base images (`NEEDS_NETWORK` in `scripts/ci/test.mjs`);
- the tests that build the sample product, where Thanos's sandbox runs a real `npm ci` against the npm registry.

The run ends with a "not run" list: every skipped test by name. A
test file or skill that reports no test at all fails the build.

`thanos/` has no package of its own, so its type check runs with the portal's compiler.

## Who can start a build

| Pull request | Builds |
|---|---|
| From a branch in this repository (needs write access to push) | at once |
| From a fork, author has write, maintain or admin | at once |
| From a fork, anyone else | after approval |

A build waiting for approval shows a failed `test` status reading "Pull request approval required for starting a build".
A collaborator with write access or higher reads the change, then comments `/codebuild_run(<head SHA>)`. A new push needs a
new approval. **Approving runs the pull request's code** with the CI role, including its token for the GitHub connection,
so read the whole diff first, `package.json` scripts and tests included.

The role has two log actions on its own log group, and `GetConnectionToken` and `GetConnection` on the one connection.
Those two are what the CodeBuild user guide lists for a service role using a GitHub connection, so the build needs them
and they cannot be taken from the code it runs. The approval rule is what limits who reaches them.

## Scans

`scripts/ci/scan.sh` runs three scans. Each finding is printed with its reason and fails the build. So does a scan that
could not run, and a file that had to be read and was not: one that does not parse, or that the tool passed over. The tools are pinned by version and checksum and the code rules by commit, and nothing in the scanned
tree (an ignore file, a settings file, a comment) turns a scan off. `scripts/test/scan.test.ts` plants a fault of each
kind in a scratch copy and checks that the scan fails.

| Scan | What it reads | What fails |
|---|---|---|
| `code` | TypeScript, JavaScript and Python, tests left out | any warning or error of the Semgrep community rules, run by Opengrep |
| `templates` | every Dockerfile, `infra/`, and the AWS and Google Cloud templates Thanos generates (without data protection, with it, with a domain and HTTPS on AWS, and a preview on Google Cloud), and the copies of them its tests keep | a high or critical misconfiguration (Trivy) |
| `images` | every Dockerfile's base images | any image not pinned by digest, or a critical flaw with a fix in the operating system packages of the base that ships (Trivy). High ones are printed |

**To accept a finding,** add a line with the reason: `scripts/ci/code-accepted.txt` for code,
`scripts/ci/generated-templates.trivyignore` for the templates Thanos generates and their copies in its tests. `not-read <file>` in the first list accepts a
file the tool cannot parse. Nothing is accepted for `infra/` or the
Dockerfiles. Two code rules match nearly every file call here and are off, so **path traversal is not covered by the
scan**; the tests of each server cover it.

**The image scan reads what the portal image is made of, not the built image.** CI has no privileged mode, so it cannot
build one. The base image's system packages are scanned here, the production packages by the lockfile audit, and the
Dockerfile by the template scan. npm, which comes with the base image, is removed from the portal image. Turn on
scan-on-push in the registry that receives the image to scan the result as well. The sample product's image keeps npm, and
its npm packages are not scanned.

A new flaw can be published at any time, so the image scan can start to fail without a change here. Take the newer
digest of the same tag, in every `FROM` line that names it.

The scans take about 40 seconds on two CPUs, longer on a busy host, and run beside the dependency audit.

## The build image

The template takes the build image as the parameter `BuildImage` and refuses a tag that moves, such as
`aws/codebuild/standard:7.0`. AWS lists the exact versions only to an account, so the template has no default. To read them:

```bash
aws codebuild list-curated-environment-images --region us-east-1 \
  --query "platforms[].languages[].images[?name=='aws/codebuild/standard:7.0'].versions[]" --output text
```

Take the newest one. To update a stack that is already there, name only this parameter: `aws cloudformation deploy` keeps
the value of every other one, as `UsePreviousValue` does. Later updates keep `BuildImage` too, unless you name it.

```bash
export BUILD_IMAGE='<the newest version from the list>'
aws cloudformation deploy --region us-east-1 --stack-name bcl-fleet-ci \
  --template-file infra/codebuild-ci.yaml \
  --parameter-overrides BuildImage="$BUILD_IMAGE" \
  --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset
```

Then follow "Updating the live project" from step 2. Until the owner does this, the live project keeps the image
and the build limit it has, and everything else in CI works as described: the scans run from `scripts/ci/audit.sh`, which the live build already calls.

An exact version is not the one AWS keeps ready on its build hosts, so a build may wait longer to start.

## When no build starts

The project runs a limited number of builds at a time (`ConcurrentBuildLimit`, 10 in the template). A push that arrives while
that many are running gets no build and no `test` status, and GitHub shows it as pending for good. It is not queued:
push again with your next change, or merge `main` into the branch, once a build has ended.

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
    BuildImage="$BUILD_IMAGE" \
  --capabilities CAPABILITY_NAMED_IAM
```

## Updating the live project (owner)

The template is not applied by CI. First see whether the live project still matches the last template that was applied,
since a difference would explain results the template cannot:

```bash
aws cloudformation detect-stack-drift --region us-east-1 --stack-name bcl-fleet-ci
aws cloudformation describe-stack-resource-drifts --region us-east-1 --stack-name bcl-fleet-ci
aws codebuild batch-get-projects --region us-east-1 --names bcl-fleet-ci \
  --query 'projects[0].source.buildspec' --output text        # compare with BuildSpec in infra/codebuild-ci.yaml

# The log of the last build: which commands ran, as which user, and what was skipped.
BUILD_ID="$(aws codebuild list-builds-for-project --region us-east-1 --project-name bcl-fleet-ci \
  --sort-order DESCENDING --query 'ids[0]' --output text)"
aws logs get-log-events --region us-east-1 --log-group-name /aws/codebuild/bcl-fleet-ci \
  --log-stream-name "${BUILD_ID#*:}" --start-from-head --query 'events[].message' --output text
```

Then, after a change to `infra/codebuild-ci.yaml` is merged to `main`:

1. Check out `main`. Create the change set without running it, then read it. Expect changes to `ServiceRole` and `Project`
   only, with no replacement:

   ```bash
   aws cloudformation deploy --region us-east-1 --stack-name bcl-fleet-ci \
     --template-file infra/codebuild-ci.yaml \
     --parameter-overrides ConnectionArn=arn:aws:codeconnections:us-east-1:566332862296:connection/1f9d7c45-eb71-44d5-a4fa-d7479a4fb1fd \
    BuildImage="$BUILD_IMAGE" \
     --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset
   ```

2. Run the `aws cloudformation execute-change-set` command it prints (or execute the change set in the console).
3. Confirm the approval rule. This prints `FORK_PULL_REQUESTS` and the three roles:

   ```bash
   aws codebuild batch-get-projects --region us-east-1 --names bcl-fleet-ci \
     --query 'projects[0].webhook.pullRequestBuildPolicy'
   ```

4. Start a build of `main` (below). Confirm it succeeds and that the commit shows the `test` status; that proves the
   reduced role can still clone and report. If it fails with an access-denied error on the connection, apply the previous
   version of the template (`git show <previous commit>:infra/codebuild-ci.yaml > /tmp/previous.yaml`) and report the
   error text.
5. Open a pull request from a fork with an account that has no write access, and confirm that it waits for approval.

Open pull requests cut before the current CI scripts need `main` merged into them.

## Repository settings (owner)

These are GitHub settings, not files. All are free for a public repository.

1. **Settings > Advanced Security** (named "Code security" on some accounts): enable **Secret Protection** (secret
   scanning), then **Push protection**.
2. On the same page, enable **Dependency graph**, **Dependabot alerts** and **Dependabot security updates**.
3. **Settings > Rules > Rulesets > New branch ruleset**: name `main`, enforcement **Active**, bypass list empty, target
   **Include default branch**. Enable **Restrict deletions**, **Block force pushes**, **Require a pull request before
   merging** (1 approval; dismiss stale approvals; require approval of the most recent push) and **Require status checks
   to pass** with the check `test` (require branches to be up to date). The check appears in the picker once it has run.

## Start a build by hand

To start a build by hand on a branch or SHA:

```bash
BUILD_ID="$(aws codebuild start-build --region us-east-1 \
  --project-name bcl-fleet-ci \
  --source-version "$SHA_OR_REF" \
  --query build.id --output text)"
```
