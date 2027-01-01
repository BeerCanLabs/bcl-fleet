# Thanos infrastructure and Tessa test environments

Tickets: [#108](https://github.com/BeerCanLabs/bcl-fleet/issues/108) (Thanos cloud credentials and environment) and
[#111](https://github.com/BeerCanLabs/bcl-fleet/issues/111) (Tessa tests builds Thanos deploys).
Intent: [ga.md](ga.md), "What setup includes":

- **Thanos can create cloud infrastructure.** Thanos has cloud credentials and an identified environment where he
  can create cloud infrastructure. That environment could be per product registered in the factory. If Thanos
  cannot generate infrastructure, he cannot do his job.
- **Tessa can test.** Tessa has Playwright skills and whatever infrastructure is needed to set up and run testing.
  That includes browser-based UI tests, and integration tests against real builds that Thanos deploys to test
  environments through CI/CD tools.

The fleet installs on a factory in AWS or GCP, so everything here is designed for both clouds. Installing the
fleet itself on GCP is [#107](https://github.com/BeerCanLabs/bcl-fleet/issues/107) and is separate.

Code lives in `thanos/` (provisioning, deploy record, readiness) and `qa/` (Tessa's setup and environment run).

## 1. How Thanos gets cloud credentials

Thanos never holds a secret value in code, config, records or logs. The environment record holds only a
**credential reference**: the name of a place where the credential lives.

| Cloud | Credential reference forms | How the credential reaches the tool at run time |
|---|---|---|
| AWS | `keymaster:<agent>/<name>`, `aws-profile:<profile>`, `env:<PREFIX>`, `aws-default` | Keymaster injects it into the harness at run time (factory adopters, [access/secrets.md](../access/secrets.md)). A named AWS profile, a prefixed set of `AWS_*` variables, or the default AWS credential chain (for example an IAM role attached to the machine or task Thanos runs on). |
| GCP | `keymaster:<agent>/<name>`, `gcp-account:<account>`, `env:<PREFIX>`, `gcp-default` | Keymaster, a named gcloud account (including an impersonated service account), a prefixed service-account key file path (`<PREFIX>_GOOGLE_APPLICATION_CREDENTIALS`), or Application Default Credentials (for example the service account of the Cloud Run or Compute instance Thanos runs on). |
| local | `local` | None. The local cloud fake on the machine running Thanos (see section 3). |

Rules:

- A reference is a name. If a value that looks like a secret (an AWS key id, a private key, a token, a URL with a
  password) is given as a reference or anywhere in an environment record, the write is refused with
  `secret_rejected` and the value is not repeated.
- The reference must belong to the cloud: AWS takes `keymaster:`, `aws-profile:`, `env:` or `aws-default`; GCP
  takes `keymaster:`, `gcp-account:`, `env:` or `gcp-default`. A reference for the other cloud is refused when the
  environment is recorded.
- A `keymaster:` reference is resolved at run time from where the factory harness delivers it (see "Credentials held in Keymaster" below). When it was not delivered, cannot be used, or the cloud refuses it, `thanos readiness` reports it as **Not reachable** with the reason, never **Not checked**. The Product Portal never gets it, so it tries nothing with it and goes by what Thanos reports (section 7).
- When Thanos runs a cloud CLI, he resolves the reference into the child process environment only. He never
  prints it, and cloud CLI output is scrubbed of secret-shaped values before it is shown or recorded.
- The recommended credential for a real cloud is a **role Thanos assumes** (an AWS IAM role, a GCP service
  account) limited to the product environments, not a long-lived key.
- Whether the credential works is checked, not assumed: `thanos check` asks the cloud who the credential is
  (AWS `sts get-caller-identity`, GCP the active account and project). A reference that cannot be resolved, or a
  cloud that refuses it, is reported as **not reachable** with the reason.

## 2. How the environment is identified per product

Each product works in the fleet's cloud, unless a fleet admin records an environment of its own for it.

### The fleet's cloud

A fleet admin connects a cloud once, with the environment of the fleet's test product, and lets Thanos create and deploy. That covers
every product, also those added later. Nobody does anything for a single product.

- A product without a record of its own gets one from the test product's when Thanos or Tessa first asks for it: the same cloud, account, region,
  environment name, credential reference, `allowedFrom` and `protectData`. `domain` and `hostedZone` belong to one product and are never copied.
- Each product has resources, state, database and a CI/CD job of its own. Names come from the product's id, as below.
- A record that a fleet admin made is never written over. To give a product an environment of its own, record it before the first deploy.
- When the fleet's cloud changes, a product that has nothing in the cloud follows. One that has something stays where it is.
- While Thanos may not create, or deploys are off for the product, nothing is recorded.
- On AWS with `protectData` each product still needs a domain of its own, from a fleet admin.
- The product stays where it is from the moment its first creation is started, also before the job says what it made.
- The job of such a product gets no hook and no key. The secret of the hook is the fleet's, and the account that builds a product's Dockerfile
  could read it. Nothing is lost: after each merge `thanos_wait_deployed` waits for the deploy and tells Flo when it failed, with the cause. It
  also sees a build that failed before the deploy, by its check on GitHub. These jobs do not post on the pull request by themselves. A
  person can still give one job the hook or the key (section 4d, `--github-app-id`).
- One repo of a product is deployed: the first one. A story in another repo gets an answer that says so.

### The record

The environment record (`thanos/src/record.ts`) names:

| Field | Meaning |
|---|---|
| `product` | Product id from the Product Portal registry (lowercase slug). |
| `cloud` | `aws`, `gcp`, or `local` (the local cloud fake used for testing Thanos himself). |
| `account` | AWS account id, or GCP project id. For `local`, `local`. |
| `region` | Cloud region, for example `us-east-1` or `us-central1`. |
| `environment` | Environment name, for example `test`. Together with the product it names every resource. |
| `credentialRef` | Credential reference from section 1. |
| `stack` | What to create. `database-website` for the GA test product. |
| `allowedFrom` | AWS: the IPv4 addresses or ranges that may reach the app. Required before `apply` on AWS (section 3). |
| `protectData` | Whether the database is protected from loss, and on AWS the app is served over HTTPS only. Off unless the company chooses it (section 3). |
| `domain`, `hostedZone` | AWS with `protectData`: the name people open and the Route 53 hosted zone it is in (section 3). |
| `projectNumber` | Google Cloud: the number of the project in `account`. A CI job needs it to sign in ([agent-ci-jobs.md](agent-ci-jobs.md)). |

Defaults come from the fleet admin cloud settings (cloud target, region, environment), which hold names only.
A product can override any of them.

Records live in a **state directory** (`--state-dir`, or `BCL_FLEET_STATE_DIR`, default `.bcl-fleet-state/`),
one file per product: `environments/<product>.json`. On a deployed portal the state directory is on the
portal's persistent volume. Records never contain secrets.

### On a factory

In an agent's run on a factory the Product Portal keeps these records, and the run reads them from it every time, through the
factory ([portal-sign-in.md](portal-sign-in.md#agents-on-a-factory)). This needs a factory that supports agent calls to
add-ons. The commands are the same; `--state-dir` is refused there.

| | Thanos | Tessa |
|---|---|---|
| Reads | The environment record and "Let Thanos create and deploy" (section 3); his own earlier results | The environment record; the deployment she tests |
| Writes | Infrastructure, deployments, turns, previews, the CI/CD job | That she has finished with a version; her browser setup |

- Neither can write the environment record or the setting. The portal has no address for it, and the pages where a fleet admin
  does it do not take an agent.
- The portal checks each result before it keeps it: it is about the product and environment in the address, has only the
  fields such a record has, and holds no secret.
- **No answer means off.** When the portal does not answer, or refuses, Thanos creates, deploys and removes nothing and says
  why. The setting is asked again right before a deploy, so turning it off during a wait counts.
- A command works on a copy that goes when it ends. Each result is written back as soon as it is known: that an `apply` has
  begun before anything is created, and how it ended. One that cannot be written back is an error; run the command again.
- `cicd --create` and `switch push` also put the environment and infrastructure records in the state bucket for the CI/CD
  job, because nobody has a state directory to upload.
- **Turns** (section 5a) are kept in the state bucket, which the CI/CD job uses too. Tessa tells the portal that she has
  finished; Thanos frees the environment in the bucket the next time he looks (`turn show`, `turn release` or any deploy).
  A waiting CI/CD job needs neither: it goes on as soon as Tessa's result for that commit is on the pull request, or the pull
  request is closed or moves on, or the turn ends by itself.
- A deploy made by the CI/CD job is in the bucket. `deployment --refresh` brings it to the portal. Tessa does not need that:
  she also reads the job's commit status (section 6).

Resource names are `bcl-<product>-<environment>`, made safe for each cloud's naming rules. A name that is too long is
cut and ends in a hash of the whole name, so two products or two environments never share resources by accident:
40 characters for the prefix, and on GCP 30 for a service account and 25 for the VPC connector.

- **Names never change once used.** The infrastructure record (below) holds the names in use, and every command reads
  them back. An environment created before cut names had a hash keeps its earlier names. When its record is missing,
  Thanos looks for resources under the earlier name and uses them only if they are this product environment's.
- **The owner is checked before anything is changed.** Two different pairs can still give one name (`shop` +
  `eu-test`, `shop-eu` + `test`). `apply` and `destroy` read the owner first and refuse resources that belong to another
  product environment or that Thanos did not create: on AWS from the stack's `bcl:owner` tag, or the description on
  older stacks; on GCP from the labels of the Terraform state bucket and the Cloud Run service; on the local fake from
  `owner.json`. An owner that cannot be read is an error, never "none".

Records are checked again every time they are read, not only when they are written. The product given on the
command line, and the `product` and `environment` stored in a record or in a file under it, must be lowercase
slugs. A record changed on disk to contain a path (for example `../`) is refused, so no command can read, write
or delete outside the state directory.

Once infrastructure exists for a product, `env set` refuses to move that product to another cloud, account, region or
environment name until the existing infrastructure is destroyed. Otherwise the old infrastructure, and on the
local fake its running site, would be left behind with nothing recording it.

## 3. What Thanos creates

### Let Thanos create and deploy

Decided by Dale Sackrider, December 28, 2026. A fleet admin answers one question in fleet setup, **Let Thanos create and
deploy**. Yes is the approval for everything Thanos creates and deploys, for every product, also later ones. The fleet suggests no answer.

| | `apply`, `deploy`, `deploy-build`, `preview up`, `cicd --create` | Reading, `plan`, and removing an environment a person asked for |
|---|---|---|
| Yes, and the product's `deploy.enabled` is on | Work, in the product's recorded environment | Work |
| No | Refuse, write nothing, and say where to turn it on | Work |
| Not answered, or the answer cannot be read | Refuse, as with no | Work |
| Yes, but the product's `deploy.enabled` is off | Refuse for that product, even with an environment recorded | Work |

- **Where it is kept.** The portal saves the answer with who gave it and when. It writes
  `environments/<product>/switch.json` in the state directory for every product with an environment, when the answer, the
  product's `deploy.enabled` or the environment is saved, and when the portal starts. The commands read that file before
  they do anything. A save that cannot be written there is reported to the admin as an error.
- **An install from before the question** has no answer, so Thanos creates and deploys nothing there, even where an
  environment is recorded. Nothing that runs is touched. Fleet setup asks the question, the readiness list shows it as
  missing, and every refusal says so.
- **The CI/CD job reads its own copy** in the state bucket. `cicd --create` puts it there. After a change the portal tries to
  copy it again and tells the admin which jobs it could not reach; `node thanos/cli.ts switch push --product <id>` does the
  same and also works when the answer is no. A job created before this setting existed runs an earlier version of the deploy
  tool, which does not read the answer: it goes on deploying until `cicd --create` runs again or the job is removed.
- **Another state directory** (below, "Data protection") is not written by the portal. Copy `switch.json` into it, and again
  after each change.
- **Thanos does not turn it on.** His command line shows it (`switch show`) and has no command that changes it, and in an
  agent run (`FACTORY_RUN_TOKEN` is set) `env set` refuses, so he does not record an environment either. The portal accepts
  both only from a signed-in fleet admin. This is a check in his tools, not a wall around them: a program that can write the
  state directory, change its own environment variables, or call the cloud directly with Thanos's credential can get past it. Where that matters, give Thanos's runtime the
  state directory's `environments/<product>.json` and `switch.json` read-only, and limit what the credential may do.
- On a factory Thanos reads the setting from the portal (section 2, "On a factory").
- The local fake makes nothing in any cloud and is not held by the setting.

For a **database-backed website** (`database-website`), per product and environment:

| Part | AWS | GCP | local fake |
|---|---|---|---|
| Networking | A VPC with two public subnets in different zones, an internet gateway, a route table, and security groups: the app accepts HTTP only from the recorded addresses; the database accepts PostgreSQL only from the app. | Uses the project's default VPC with private services access for the database's private address, and a Serverless VPC Access connector so Cloud Run can reach it. Each product environment gets its own `/28` connector range, derived from its name. When another connector in the project has that range already, the next free one is taken. The private services connection belongs to the default VPC and is shared by every product in the project; destroying one product environment must not remove it. | A loopback port. |
| Database | Amazon RDS for PostgreSQL, not public, encrypted storage, password generated and kept in AWS Secrets Manager (never in outputs). | Cloud SQL for PostgreSQL with a private IP, password generated and kept in Secret Manager. | A PostgreSQL cluster for this product environment, on the machine (section 4c). |
| Hosting (compute) | Amazon ECS on Fargate: a cluster, a task definition running the product image, and a service whose tasks get a public IP (no load balancer, to keep a test environment cheap; with data protection there is one, for HTTPS). The task gets `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD` (the password from Secrets Manager). Until the first deploy the service runs a placeholder web server. | Cloud Run service running the product image, connected to Cloud SQL through the Cloud SQL socket at `/cloudsql/<connection name>`. It gets `DB_HOST` (that socket directory), `DB_NAME`, `DB_USER` and `DB_PASSWORD` (from Secret Manager), and runs as its own service account, which is granted permission to read the password secret and to connect to Cloud SQL. Until the first deploy it runs a placeholder image. | A Node process running the product build. |
| Image store | Amazon ECR repository for the product image. The repository is emptied when the stack is deleted, so `destroy` can finish. | Artifact Registry repository for the product image. | The build directory. |
| Deploy records | An S3 bucket `bcl-<product>-<environment>-fleet-state` holding the fleet state directory the CI/CD deploy reads and writes. | A Cloud Storage bucket with the same name. | The state directory on the machine. |

On GCP the APIs the stack needs (Compute, Service Networking, Serverless VPC Access, Cloud SQL Admin, Secret
Manager, Artifact Registry, Cloud Run, Cloud Storage) are enabled by the stack and left enabled on destroy.

The database password on GCP is generated by Terraform, so it is stored in Terraform state. That state is kept in a
bucket of the project, `<prefix>-tfstate`, separate from the fleet state bucket so that CI/CD jobs cannot read it. It
is private and versioned, is never printed, and must be protected like the secret store: whoever can read the bucket
can read the password. Terraform locks it, so two machines cannot change one environment at once. Thanos creates the
bucket before the first `apply` and deletes it after a complete `destroy`.

State that an earlier version kept in the state directory (`work/<product>-<environment>/terraform.tfstate`) is moved
to the bucket by the next `apply` or `destroy` on that machine. The local copies are left as `terraform.tfstate.moved`
and `terraform.tfstate.backup`; delete them when the move is confirmed. If state is found in both places, Thanos stops
and says so. On a machine that has neither, he refuses, because Terraform would otherwise report success and leave
everything running.

### Who can reach an environment on AWS

The app accepts connections only from the addresses recorded for it. With none recorded, `apply` refuses, `plan` fails
and readiness says so; Thanos never opens it to everyone. A range wider than `/8` is refused.

```sh
node thanos/cli.ts env set --product <id> ... --allow-from 203.0.113.7,198.51.100.0/24
node thanos/cli.ts apply --product <id> --allow-real-cloud
```

`env set` without `--allow-from` keeps the addresses recorded earlier. The portal's
`PUT /portal-api/thanos-environments/<product>` takes them as `allowedFrom`, and the chat
asks a fleet admin for them when an AWS environment has none. It never suggests one. Previews use the addresses of the product's environment.

Record every address that has to get in:

- **the people** who look at the environment;
- **Tessa**, which is the outgoing address of the factory she runs on;
- **the deploy job**, because a deploy is recorded only after it reached the health check. AWS publishes CodeBuild's
  addresses in `https://ip-ranges.amazonaws.com/ip-ranges.json` under the service `CODEBUILD` for each region. They are
  shared by every CodeBuild user in the region, and they can change.

An environment made before this rule keeps its open rule until the next `apply`, which needs the addresses.

**HTTPS.** Without data protection the app on AWS answers plain HTTP on port 8080. With it, HTTPS only (below). Cloud Run
always has an https address, sends plain HTTP requests there, and is open to the internet.

### Data protection

An environment is cheap and quick to remove. `env set --protect-data` makes its data hard to lose. The company chooses it, also in the setup chat;
the fleet does not suggest it and does not treat such an environment as another kind: pull requests, previews and deploys
work the same.

| | Without (the default) | With `--protect-data` |
|---|---|---|
| Deletion protection of the database | Off | On, on both clouds |
| Final snapshot when it is deleted | None | AWS: yes. Google Cloud: none, so export the database first |
| Backups | AWS 1 day, Google Cloud off | 14 days on AWS; 14 backups with point-in-time recovery on Google Cloud |
| Traffic | AWS: plain HTTP on port 8080. Google Cloud: HTTPS | HTTPS only, on both clouds |

**HTTPS on AWS needs a domain name** in a Route 53 public hosted zone of the same account:

```sh
node thanos/cli.ts env set --product <id> ... --protect-data --domain notes.example.com --hosted-zone Z0123456789ABCDEFGHIJ
```

- The stack then also has a certificate (made and renewed by AWS), the address for the name, and a load balancer whose only
  listener is HTTPS on port 443. The allowed addresses reach the load balancer; only the load balancer reaches the app.
  Between those two, inside the environment's own network, the traffic is plain HTTP.
- Without a domain, `apply` refuses and `plan` and readiness say so. An environment made with data protection before this
  goes on as it is, over HTTP, until its next `apply`, which needs the domain. That `apply` puts the placeholder page back, so
  deploy again after it. Removing such an environment works without a domain.
- After the `apply`, run `cicd --create` again where a state directory is uploaded by hand, or upload it again: the deploy job
  finds the https address in the environment and infrastructure records.
- `plan` and `apply` check that the hosted zone is public and holds the name. They cannot see whether the zone is in use: when
  its parent domain does not point to it, the certificate waits, `apply` gives up after an hour, and CloudFormation ends the
  attempt by itself later. The name must have no address yet.
- Deletion protection of a new environment, and of a new load balancer, is turned on in a second step, so a failed first
  attempt can be cleaned up: run `apply` again, or `destroy`.
- A deploy uses the domain of the last `apply`. The certificate's proof record stays in the hosted zone after `destroy`.
- On a factory, upgrade the portal together with Thanos: a portal from before this refuses an infrastructure record that names a
  domain.
- A preview is never protected, so on AWS it answers plain HTTP. On Google Cloud it answers HTTPS, as every address there does.

- **To remove one**, turn the protection off first, only when a person asked for the environment to be removed:
  `apply --product <id> --allow-delete --allow-real-cloud`, then `destroy`. Any later `apply` without `--allow-delete`
  turns it on again.
- `--no-protect-data` is refused once the environment exists.
- A pull request deployed there runs on the protected database, as in any environment, so its code can change or delete
  what is in it. The setup chat says so when it asks. A preview has a database of its own,
  which is not protected, because a preview is removed again.
- **A state directory holds one environment for a product** (accepted for now, December 27, 2026). A company that wants a
  second one gives it another name and passes its own directory to every command: `--state-dir <directory>`. Back up both.
  The portal shows only the environment in its own state directory.
- Added cost, estimated from list prices: the load balancer, about $16 to $25 a month on AWS; snapshots and backups past the size of the database, about $0.10 per GB a month
  on AWS; about $0.08 per GB a month and logs on Google Cloud.

Infrastructure is described as code:

- AWS: a CloudFormation template generated for the product and environment (`thanos/templates/aws.ts`).
- GCP: a Terraform module generated for the product and environment (`thanos/templates/gcp.ts`).
- local: the same resource list, created on the machine.

Commands (`node thanos/cli.ts ...`):

- `plan`: **dry run**. Shows every resource that would be created, changed or removed, and creates nothing.
  AWS: the generated template is checked with CloudFormation `validate-template`, and if the stack already
  exists its resources are listed to show what would be added. When no credentials are available, the template is
  only parsed locally and the plan says AWS was not asked. GCP: `terraform validate`, then `terraform plan` when
  the credential is reachable. local: compares the record with what exists.
  `plan` exits non-zero when the cloud rejects the template or the plan fails.
- `apply`: creates or updates the infrastructure. The infrastructure record
  (`environments/<product>/infra/<environment>.json`) is written **before** anything is created, with `status`
  `applying`, then `ready`. After a failure it stays, as `failed` with the `reason`, so something half created is never
  forgotten, and `env set` still refuses to move the product. Run `apply` again to continue. `startedAt` says when the last try began.
  When the credential is not delivered, the cloud refuses it, or it is for another account, nothing is begun: the record then says `failed` with the
  reason and `refused`, and also `nothingMade` when nothing was ever begun before. Only then may the product move without a `destroy`. An AWS stack left in
  `ROLLBACK_COMPLETE` by a failed first create, which AWS cannot update, is deleted and created again.
- `destroy`: removes the product environment's infrastructure and **waits until it is gone** (a database takes several
  minutes). On AWS it empties the state bucket first, because CloudFormation does not delete a bucket with files in it.
  Then it clears the infrastructure and deployment records. If the delete fails, both records stay, as
  `destroy-failed` with the reason. The CI/CD job and its roles are not part of the infrastructure; `destroy` says so
  when they still exist.
- Terraform is never cut off at a time limit: it is asked to stop, and has 10 minutes to save its state and release its
  lock.
- `check`: reports whether the credential reference resolves and the cloud accepts it.

Real apply to AWS or GCP needs the credential to work and costs money (RDS, Cloud SQL and Fargate are billed
while they exist), so `apply`, `deploy` and `destroy` on `aws` or `gcp` refuse unless `--allow-real-cloud` is
given, whether or not the infrastructure has been created yet. `plan` never creates anything.

The flag guards against a mistyped command. It is not an approval and no person has to supply it: Thanos and the CI/CD job
pass it themselves. "Let Thanos create and deploy" in fleet setup (section 3) is the approval to create infrastructure, deploy, and create or
recreate the CI/CD job ([workflow.md](../process/workflow.md#thanos-is-approved-by-being-enabled)). Destroying is not covered: Thanos
does it only when a person asked.

## 4. How deploys happen through CI/CD

Thanos deploys through the cloud's CI/CD tool, not from a laptop:

- AWS: AWS CodeBuild, in two jobs (section 4a). `thanos cicd` generates `buildspec-build.yml` and `buildspec-deploy.yml`.
- GCP: Cloud Build. `thanos cicd` generates `cloudbuild.yaml`.
- local: the same deploy steps run on the machine.

A deploy for a pull request or a merged head:

1. Builds the product image (or build) from the exact commit SHA.
2. Pushes it to the image store (ECR or Artifact Registry).
3. Updates the hosting (ECS service task definition, or Cloud Run revision) to that image, with the database
   connection read from the secret store at start.
4. Waits until the app answers its health check. The deploy is recorded as failed when the health check fails,
   when health reports the database unreachable, or when health reports a commit (`sha`) different from the
   commit being deployed.
5. **Records the test environment** (section 5).

The product must be built for this hosting: a `Dockerfile` at the repository root that listens on port 8080 and
connects to PostgreSQL with `DB_HOST`, `DB_PORT` (optional, default 5432), `DB_NAME`, `DB_USER` and
`DB_PASSWORD`. On GCP `DB_HOST` is a Unix socket directory (`/cloudsql/...`), which PostgreSQL clients accept as
the host. The product repository does not need the `bcl-fleet` source: the deploy job runs its own pinned copy of
the deploy tool (section 4a). The generated jobs name their builder images by digest, and check every program they
download against its published checksum before unpacking it.

`thanos deploy` on the local fake runs these steps on the machine. On AWS or GCP it performs steps 3 to 5 for an
image that has already been pushed (`--image`); building and pushing the image is the CI/CD job's part.

In the local fake the same steps run with a build directory and a Node process, and the health check is real. The
product's process, and the installation of its dependencies, get a short allow-list of environment variables plus the
`DB_*`, `PORT`, `HOST` and `BUILD_SHA` settings; they never inherit the environment Thanos runs in.

**Product code on this machine.** Installing packages runs the product's own scripts, and those could read your files. On Linux
the install and the running product therefore get a disk of their own. It holds the system's folders (`/usr`, `/etc`, `/opt` and
the like), Node and npm, all read-only, and the build, which they may change. There is no home folder, no Thanos state, no file
his variables name as a credential, no terminal, no other process, and no socket file of another program.

- The product's database user may use its own database and nothing else. A local database made before December 28, 2026 gave it
  the rights of an administrator, through which it could read your files, so `apply` and `deploy` refuse it: run `destroy`,
  then `apply`. The data in it is lost.
- This uses `unshare`, `setsid`, `setpriv` and `pivot_root` from util-linux and needs no administrator rights. Some containers and Linux
  settings do not allow it, and macOS does not have it. **There the install scripts do not run** (`npm --ignore-scripts`), and
  `deploy` says so. The product itself still runs there, with your files in reach, so deploy only code you trust on such a machine.
- `~/.npmrc` is not read. For another package registry set `npm_config_registry`. A registry that needs a sign-in does not work
  for a local deploy.
- The network stays in reach, and with it whatever listens on this machine without asking who calls. That includes sockets
  without a file (abstract sockets), which some Linux desktops use for the display: on a desktop, deploy only code you trust.

### 4a. The CI/CD job and its permissions (GA gap 6)

Intent: Tessa tests real builds that Thanos deploys to test environments **through CI/CD tools**. Generating the
build spec is not enough: the CI/CD job itself, and the permissions it runs with, must exist, and Thanos must
be able to create them for a product environment.

- `node thanos/cli.ts cicd --product <id>` writes the build spec, as before.
- `node thanos/cli.ts cicd --product <id> --create [--repo <owner/repo>] [--branch <name>] [--allow-real-cloud]`
  creates or updates the CI/CD job for the product environment and records it in
  `cicd/<product>/job.json` in the state directory (names only, never a secret):
  - **AWS:** two CodeBuild projects, described under "The trust boundary" below, and an EventBridge rule
    `<prefix>-deploy` that starts the second when the first succeeds.
    - `<prefix>-build` takes its source from `--repo` and builds pull requests and pushes to `--branch` (default
      `main`). Its role `<prefix>-build` may write its own logs and its own output, and look up where the output bucket
      is. It can read no file.
    - `<prefix>-deploy` has no source and no webhook. Its role `<prefix>-codebuild` may, only for this product
      environment: read the records of the build project, push to and pull from the product's ECR repository, read
      and write the product's state bucket, update the product's ECS service and register its task definition, pass
      the task execution role to ECS, and write its own CloudWatch logs. The deploy step finds the test environment
      URL from the running task, so the role may also list and describe the tasks of the product's ECS service. Two
      reads cannot be limited to one resource in AWS IAM and are allowed on all resources: registering and
      describing task definitions, and describing network interfaces (read only). The project does not run in a
      VPC, so the role gets no permission to manage network interfaces.
    - Every role Thanos generates can be used only by the one project or rule it is for, in this account
      (`aws:SourceArn` and `aws:SourceAccount` in its trust policy).
    - If the webhook or the rule cannot be created, `--create` reports `failed` and says why.
    - Without `--repo` (and none recorded earlier) only the deploy project is created, and nothing builds for it.
  - **GCP:** the Cloud Build service account `<prefix>-build` in the project, granted only for this product
    environment: Artifact Registry writer on the product repository, Storage object admin on the state
    bucket, Cloud Run developer on the product service, service account user on the Cloud Run runtime service
    account, and permission to write logs, which Cloud Logging grants only for the whole project. A Cloud
    Build trigger `<prefix>-deploy` runs the generated `cloudbuild.yaml` on pushes to the configured branch only
    (`--branch`, default `main`) when `--repo` names a connected GitHub repository. Running `--create` again also
    sets the trigger's branch. The generated file is kept in the state directory, not in the product
    repository, so the trigger carries it as its own build configuration. If the trigger cannot be created or
    updated, or a permission cannot be granted, `--create` reports `failed` and says why.
  - **local:** a recorded local CI job that runs the same steps on the machine.
- Creating on AWS or GCP needs `--allow-real-cloud`, like `apply`. Without it the command refuses and creates
  nothing.
- `node thanos/cli.ts cicd --product <id> --status` reports whether the job and its permissions exist. On GCP,
  when the recorded job names a repository, the trigger must exist too; a missing trigger is reported as
  `missing`, and the command exits 1. On AWS it checks that the project and its role exist, and reports a project
  made by an earlier version of this command as `outdated` (exit 1).
- `--create` keeps the repository, branch and GitHub App recorded by an earlier `--create` when they are not given.

#### The trust boundary

Tessa tests a pull request before it is merged (#111), so code nobody has approved has to be built and run. The rule
is: **unmerged code never runs where a credential is.** On AWS:

| | Build job `<prefix>-build` | Deploy job `<prefix>-deploy` |
|---|---|---|
| Runs | The pull request's `Dockerfile` and everything it calls | Only the pinned deploy tool |
| Started by | GitHub: a pull request, or a push to the configured branch | The EventBridge rule, after a build succeeds |
| Pull requests from forks | Start only after a comment by someone with write access | |
| Role | Its own logs, and `untrusted-builds/` in the state bucket | The product environment's deploy permissions |
| GitHub App key | None | By reference, when configured |
| Repository checkout | Yes | None |
| Docker, privileged mode | Yes | No |

How an image crosses:

1. The build job saves the image as a file, and CodeBuild stores it under `untrusted-builds/<build id>/`. The build
   job's definition, including its commands, is held by CodeBuild, not read from the repository.
2. The rule starts the deploy job with one value, the build id. The deploy job believes nothing the build wrote.
   `thanos deploy-build` asks CodeBuild for its own record of that build and refuses it unless it is a successful build
   of `<prefix>-build`, from the configured repository, for a pull request or the configured branch.
3. The commit and the pull request number come from that record. So does the SHA-256 checksum of the output. A file
   that does not match is refused, so one build cannot pass its image off as another's.
4. `crane` copies the image file to ECR as data. It is never started in the deploy job, and there is no Docker there.
   The ECS task runs the image **by digest**, so a tag changed later has no effect.
5. The deploy tool is a copy of Thanos's own `thanos/` source from where `cicd --create` ran. It is stored in the state
   bucket, and its checksum is part of the deploy job's definition. Updating Thanos does not change a job until
   `cicd --create` is run again.

What is on the other side, on purpose: the deployed test environment runs the pull request's code, with that
environment's database password and data. Its container has no AWS role of its own. Use a test environment only for
test data.

**Google Cloud** has one job. It runs only for pushes to the configured branch, so everything it builds is merged, and
its build may share a machine with the deploy role. It follows the same rules for the deploy tool (pinned copy,
checksum, outside the checkout), for images and for downloads. State and the tool are on a volume, `/bcl`, not in
`/workspace`, which is the Docker build context. It never runs for another branch or a pull request.

Pull requests are built on Google Cloud only when previews are on (section 5b), by a job of their own that holds to the same
rule. `cicd --create` makes it then, and removes its trigger when it runs after previews were turned off:

- The trigger `<prefix>-branch` builds every push to a branch of the repository itself, except the configured branch. Pushing there needs
  write access, so what the fleet's apps and the team push is built at once, in a private and in a public repository. The check is on
  the commit, so the pull request shows it. Its commands are held by the trigger, not read from the repository.
- **A pull request from a fork is not built**: no trigger acts on pull requests. It has no check from this job and no preview. To
  test one, someone with write access reads it and pushes its commits to a branch of the repository.
- Until version 0.45.1 the trigger was `<prefix>-pr` and acted on pull requests. Google held each one of a GitHub App, which it does not
  count as a collaborator, until a person wrote `/gcbrun`. `cicd --create` makes the new trigger first and then removes that one;
  `--status` says `outdated` until then. The name of the check changes with it: a branch rule that requires the old name needs the new one.
- A branch is built also when it has no pull request, at each push and when it is made. A build stops after 30 minutes at most, and
  its image goes after 14 days. A build costs machine time only; a preview is made for an open pull request, never for a branch.
- It runs as the service account `<prefix>-pr`, which may write its own logs and push to the image store `<prefix>-pr`, and
  nothing else. It has no secret and no deploy tool. Images there are deleted after 14 days.
- Nothing it writes is believed. `preview up` asks Cloud Build for its record of a successful build by that trigger, of that
  commit, and runs the image by the digest in the record. The build step hands that digest to Cloud Build
  (`results.buildStepOutputs`) after its push.

**A version without a `Dockerfile`.** The first pull request of a new product holds only its map, and the `Dockerfile` comes with
the first story. Every check has to be green before the fleet merges, so on both clouds:

- **The build** ends well, says "There is nothing to build yet" and pushes nothing. With a `Dockerfile`, a build or push that
  fails still fails the job.
- **A deleted `Dockerfile` fails the build**: the job looks for one in the version's history. Cloud Build fetches one commit only,
  so the job asks for the rest first. When that is refused, the build ends well and its log says that the history could not be read.
- **The deploy job** after a merge, and on AWS after any build, ends well with `status: "skipped"` and "there is nothing to deploy
  yet". It writes no deployment record, posts nothing and starts nobody. When the last record is of a merge that was deployed, a
  merge without a `Dockerfile` is a failed deploy, whatever the build could see.
- **A preview** is left out: `preview up` answers `status: "skipped"` with the reason and exits 0, and `preview sync` lists the pull
  request under `waiting`. On AWS both say that the image store has no build of it.

A job made by an earlier version fails on such a version until `cicd --create` runs again. A check that failed before stays red: the
build has to be run again, or the pull request needs a new commit. On Google Cloud so does every pull request that was last pushed
before `cicd --create` made the branch trigger, when it still needs a check or a preview: only builds of that trigger count.

To renew a pinned image or program, change its digest or checksum in `thanos/src/cicd.ts` (the registry's
`Docker-Content-Digest` for a tag; the publisher's checksum file for a download), then run `cicd --create` for each
product.

#### Updating a pipeline made by an earlier version

Run `cicd --product <id> --create --allow-real-cloud` for each product,
with a credential that may also manage EventBridge rules. It turns the
existing project into the deploy job, and creates the build job, the rule and the new webhook. The repository,
branch and GitHub App are kept from the record; if the state directory has no `cicd/<product>/job.json`, give `--repo`,
`--branch` and the GitHub flags again. Run `thanos apply` once to add the rule that deletes build output after 7 days, and to limit the task execution role.
On GCP the same command replaces what the trigger of that name does, as a whole. If it names an earlier build service account that the job no
longer uses, remove the roles that account was given.

### 4b. The deploy record on the pull request (GA gap 6)

After a deploy for a pull request, Thanos posts the deploy record on that pull request with his own GitHub
App (section 5), so the team and Rev see which commit is deployed where:

- `node thanos/cli.ts deploy ... --pr <n> --repo <owner/repo>` posts one commit status on the deployed commit
  (context `thanos/deploy/<environment>`, state `success` when deployed, `failure` otherwise, with the URL or the
  reason) and one comment on the pull request, updated in place on later deploys, naming the environment, the
  commit, the URL, the status and whether the database is reachable. The comment never holds a secret.
- Thanos's GitHub App credentials come from the environment by reference: `THANOS_GITHUB_APP_ID`,
  `THANOS_GITHUB_APP_PRIVATE_KEY` (or `THANOS_GITHUB_APP_PRIVATE_KEY_FILE`) and the installation, or a token in
  `THANOS_GITHUB_TOKEN`. They are never printed or recorded.
- When no GitHub credentials are available, the deploy still records the environment, and the result says the
  pull request was not posted and why.
- The same holds when GitHub cannot be reached or answers with an error: the deploy stays recorded, the command
  prints the deploy result with the reason the pull request was not posted, and the exit code is the deploy's
  own (0 when deployed).
- When Thanos cannot read the pull request's existing comments, he does not post a new comment, because he
  cannot tell whether his comment is already there. The result says the comment was not posted and why.
- `deploy ... --pr <n>` without `--repo` still deploys and records the environment, and does not
  refuse. If the repository is not known from the CI/CD environment either, the result says the pull request was
  not posted because `--repo <owner/repo>` was not given. The exit code is the deploy's own.
- A deploy run by the CI/CD job posts the record too, when the pull request is known:
  - A deploy run by the CI/CD job reads the repository and the pull request from what the CI system knows
    about the build. On AWS the repository is part of the deploy job's definition, and the pull request comes from
    CodeBuild's record of the build (section 4a). A job that has a source of its own can still use
    `CODEBUILD_SOURCE_REPO_URL` and `CODEBUILD_WEBHOOK_TRIGGER` (`pr/<n>`). On GCP, the spec passes the
    trigger's repository as `BCL_CI_REPO`, and `BCL_CI_PR_NUMBER` when the trigger is a pull request
    trigger.
  - When the CI/CD job knows the repository but not the pull request (for example a push to the branch), Thanos
    asks GitHub which pull requests are associated with the deployed commit, using his GitHub App, and keeps only
    the open ones whose head commit is the deployed commit. A pull request that merely contains the commit, or
    whose head has moved on, does not count. If exactly
    one does, he posts the record there. If none or several do, nothing is posted on a pull request, and the
    commit status is still posted on the commit.
  - When the CI/CD job cannot tell the repository either, the result says the record was not posted and why.
  - A deploy outside CI/CD that gives neither `--pr` nor `--repo` posts nothing, as before.
- The CI/CD job posts with Thanos's GitHub App, so the job needs that app's credentials. The job does not
  inherit the environment Thanos runs in, so `cicd --create` gives them to the job by reference:
  `cicd --product <id> --create --github-app-id <id> --github-key-secret <secret>` (and
  `--github-installation-id <id>` when the installation is known). `<secret>` is the name of a secret in the
  cloud's secret store (AWS Secrets Manager, GCP Secret Manager) that holds the app's private key. Only the
  name is recorded or written into the build spec; the key is read by the build at run time.
  - The token Thanos requests is for the one repository and asks only for commit statuses (write), issues (write, for the
    comment) and pull requests (read), whatever else the app may do.
  - **AWS:** the CodeBuild deploy project, never the build project, gets `THANOS_GITHUB_APP_ID` (and the installation id) as plain variables and
    `THANOS_GITHUB_APP_PRIVATE_KEY` from the secret (`SECRETS_MANAGER`), and the CodeBuild role may read only
    that secret.
  - **GCP:** the deploy step of the generated `cloudbuild.yaml` gets the same variables, the key through
    `availableSecrets` from the secret, and the build service account may read only that secret.
  - Without `--github-app-id` and `--github-key-secret`, `cicd --create` still creates the job, and the result
    says the CI/CD job has no GitHub App credentials, so its deploys cannot post the record on the pull request.
    `--status` says the same when the recorded job has none.

### 4c. A cloud-deployable PostgreSQL sample product (GA gap 6)

The sample product used to test Thanos and Tessa must be what the cloud stacks run: a website backed by
PostgreSQL that reads `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`, with a `Dockerfile` at its
root that listens on port 8080.

- `thanos/sample-product/` is that product. It keeps the notes board pages and `/api/notes` that Tessa's
  checks use, stores notes in PostgreSQL, and reports the database reachable on `/health` only when PostgreSQL
  answers.
- The local cloud fake uses **PostgreSQL** as its database, not SQLite: `apply` creates a PostgreSQL cluster
  for the product environment on the machine (its own data directory and port), and a deploy runs the build
  with the `DB_*` settings of that database. The recorded deploy says `"engine": "postgres"`. `destroy` stops
  and removes the cluster. When the PostgreSQL server programs are not installed, `apply` fails plainly and
  says so.

### 4d. Routine deploys need no agent

The CI/CD job builds, deploys, records and posts by itself. **A deploy that works starts nobody. A deploy that fails starts
Thanos once**, with the product, environment, commit, pull request, reason and build id.

- The job calls Thanos's own hook on the factory, `POST /api/v1/hooks/<thanos>`, with the event `deploy-failed`
  ([harness/contract.md](../harness/contract.md)) as the body. The body is signed: `x-factory-signature` is
  `sha256=<HMAC-SHA256 of the body with the hook's secret>`. Give the job the address and the secret by reference, as with the
  GitHub App:

  ```sh
  node thanos/cli.ts cicd --product <id> --create --allow-real-cloud \
    --wake-url https://<factory> --wake-agent <installed Thanos, for example acme-thanos> --wake-secret <name of the secret>
  ```

  The secret can start Thanos and do nothing else. It is kept twice: in the cloud's secret store for the job, and in the factory
  for the hook. Only its name is recorded. It is never sent, logged or given to a program as an argument, and the job that runs
  repository code never has it. Store it without a line break at the end: the factory may drop one that the job keeps, and then
  the signatures differ. On the factory its name is `DEPLOY_HOOK_SECRET`; the job's copy may have another name.
- One failure of one build starts him once. On AWS a deploy job that is run again for the same image does not start him again,
  and its log says so.
- **On an installed fleet** the install gives Thanos this webhook, with `DEPLOY_HOOK_SECRET` as the name of its secret. A person
  enters the secret once, and until then a failed deploy is recorded and posted on the pull request, and starts nobody:
  1. Make a secret, for example with `openssl rand -hex 32`.
  2. In the Agent Factory, open the credentials page of Thanos (for example `acme-thanos`) and paste it at "Signing secret for
     this agent's webhook (DEPLOY_HOOK_SECRET)".
  3. Store the same value in the secret store of the cloud that the product deploys to, without a line break at the end.
  4. Have the CI/CD job created again with the three flags above; `--wake-secret` is the name from step 3.
- `factory fleet status` and fleet setup in the portal say whether steps 1 and 2 are done. A factory from before webhooks for
  such agents cannot do this: the install says so and goes on ([it/install-path.md](it/install-path.md), "Thanos's deploy hook").
- Without the three `--wake-…` flags, a failed deploy starts nobody. It is still recorded, and posted on the pull request, and
  `cicd --create` and the job's log say what is missing.
- A deploy tool that dies counts too, and so does a failure before it runs: a download, the product records, the sign-in to the image store, and an
  image that does not build after a merge. A pull request that does not build is its author's to fix, so it starts nobody.
- These start nobody either: a version whose pull request has moved on, and "Let Thanos create and deploy" being off.
- A version that waited its whole time for the test environment (section 5a) counts as failed: it is not deployed, and the
  record says who has the environment.
- The request is sent once and not repeated, because after a lost answer the run may have started. It carries one delivery id
  for each build (`x-github-delivery`), and the factory starts one run for each id. On AWS that is the image build, so running a
  failed deploy job again for the same image does not start him a second time.
- A job that the cloud ends at its time limit (4 hours), that a person stops, or whose secret was deleted (the cloud then
  does not run it at all) starts nobody.
- A waiting job takes the test environment over when the pull request that has it is closed or has moved on, so nobody has to
  free it. On a factory, Tessa finds a job's deploy in its commit status (section 6).

A job made before this keeps working as it was until `cicd --create` runs again.

### 4e. A product's first deploy

Nobody asks for it. When the team tells Flo to go on a map, she wakes Thanos with `deploy-setup`, unless the product has its infrastructure and its CI/CD job.
He works while Cody builds the first story:

1. A plan. One that would remove or replace something, or that cannot be read, is not carried out: a person decides.
2. `apply`, about ten minutes.
3. `cicd --create`.

Flo merges no story of the product before the portal has the record of the job, because the job starts only at a push
([flow-handoff.md](flow-handoff.md#the-first-deploy)).

- **Asked again, he goes on where he stopped.** Every step begins from the portal's records, and a job that still runs is waited for. A call ends after
  35 minutes; a creation that takes longer is gone on with by the next.
- **A cause that passes is tried again,** a bounded number of times. Google Cloud does not know a new service account everywhere for a minute or two, and refuses
  when two products change the project's permissions at once. `cicd --create` waits up to two minutes for that, and Thanos's tool starts it again up to
  three times.
- **Anything else is one sentence for the one who can settle it.** Flo asks him again by herself after an hour, then after twice as long each time and once a day at most, so nobody has to say that it is settled.
- **An environment that a person had removed is not created again by itself.**
- **A story that was merged before there was a job** is built once after the job is made, as the branch is then (`cicd --build --sha <commit>`). Where the tag `ci-jobs-v1`
  is of a version without that, Cody makes one small pull request, and its merge starts the job.

## 5. How the deployed test environment URL is recorded

After a successful deploy, Thanos writes `environments/<product>/deployments/<environment>.json`:

```json
{
  "product": "notes",
  "environment": "test",
  "cloud": "aws",
  "url": "http://...",
  "sha": "<40 hex commit deployed>",
  "pr": 12,
  "deployedBy": "thanos",
  "via": "codebuild",
  "status": "deployed",
  "deployedAt": "2026-12-20T18:00:00.000Z",
  "database": { "engine": "postgres", "reachable": true }
}
```

The record holds the URL, never a database password. A failed deploy is recorded with `status: "failed"` and
the reason, so Tessa never tests a stale or broken environment as if it were the new build. The record is also
posted on the pull request as a commit status and a comment by Thanos's GitHub App (section 4b).

A CI/CD job writes the record to the state bucket, and only that one file. `node thanos/cli.ts deployment --product
<id> --refresh` brings it to the state directory of the machine where Tessa runs.

### 5a. Pull requests take turns

A product has one test environment, and Tessa refuses a version that is not the pull request's head. So a version
keeps the environment while she tests it, and other versions wait.

- A **turn** is a small record in the product's state bucket, `turns/<environment>.json`: the pull request, the head
  commit, and when the turn ends. Every write names the version of the record it replaces (S3 `If-Match` /
  `If-None-Match`, Cloud Storage generation match), and the bucket refuses it if another machine wrote first. There is
  no lock on any machine. A record that cannot be read is an error, never "free".
- The CI/CD deploy jobs use `deploy ... --take-turn`. They wait up to 120 minutes (`--wait-minutes`), then report on
  the pull request who has the environment. A waiting version whose pull request has moved on or closed gives up,
  and a version under test whose pull request has done so is replaced. So is one that Tessa has reported on: the job looks for
  a comment of an app, newer than the turn, that begins with her marker for that commit. A result that says "Not tested" has none.
  Who goes next is not ordered: it is the first to look after the environment is free.
- While a version is being deployed nobody can take the environment, not even a newer commit of the same pull request.
  Once it is up, its turn lasts 60 minutes (`--turn-minutes`), and a newer commit of the **same** pull request may
  replace it, because Tessa would refuse the old one anyway.
- A turn ends when QA releases it: `node thanos/cli.ts turn release --product <id> --pr <n> --sha <head>`. Only the
  turn of exactly that pull request and commit is released. Otherwise it ends at its expiry. A failed deploy, and a
  deploy of the configured branch, give the environment back at once.
- The deployment record has `turn.expiresAt`, so QA can see how long it has.
- `deploy` without `--take-turn` refuses to replace a version under test, unless `--ignore-turn` is given.
- `node thanos/cli.ts turn show --product <id>` says who has the environment.

On AWS a waiting deploy job is billed as build time, about $0.30 an hour for the small build machine.

### 5b. A preview for each pull request (design; off by default)

Turns (5a) make pull requests safe, one at a time. Previews let several be tested at once: each pull request gets an
environment of its own.

**What a preview is.** Another environment of the same product, named `pr-<number>`, made with the same stack, the same
names, the same ownership checks and the same records as any environment. So `apply`, `deploy` and `destroy` need no
second version, and Tessa can already test one: `environment-cli.ts --environment pr-<number>`.

**Setting.** `node thanos/cli.ts preview config --product <id> --enable [--max <n>] [--max-age-hours <n>]`, kept in
`environments/<product>/previews.json`. Without that file, or with `--disable`, no preview is created. Existing ones can
still be listed and removed.

**Naming.** Resources are `bcl-<product>-pr-<number>`, cut with a hash like every name (section 2), and carry the owner
`<product>/pr-<number>`. A product whose own environment is called `pr-<number>` cannot use previews.

**The database.** Each preview has its own database server, created empty with its own password; the app creates its
tables, as on any first deploy. No data is copied from another environment. The alternative, one shared server with a
database per preview, is cheaper and about ten minutes faster to start, but one pull request's code could then slow down
or fill the server of all others, and creating databases needs an administrator password in the deploy path. Choose it
later if start time matters more.

**Cost limits.** On AWS a preview is one `db.t4g.micro` database, one small Fargate task and one public address:
roughly **$0.04 an hour, $0.90 a day** (an estimate from us-east-1 list prices; check it against current prices).

| Limit | Default | Range |
|---|---|---|
| Previews at once (`--max`) | 2, so about $1.80 a day at most | 1 to 10 |
| Age (`--max-age-hours`), from creation; a new commit does not extend it | 24 | 1 to 168 |

The count is kept in one record in the state bucket of the product's main environment (`previews/<environment>.json`),
changed with the conditional writes of section 5a. A place is reserved **before** anything is created and freed only
**after** everything is deleted, so a preview that failed halfway still counts, because it can still cost money. Each
preview has its own VPC, and AWS allows 5 per region unless the quota is raised, counting the VPCs of other products.

**Cleanup.** `preview down --pr <n>` removes one. `preview sweep` removes those past their age and, when Thanos's GitHub
App can say so, those whose pull request is closed; it exits 1 if any could not be removed. `preview up` sweeps old ones
itself when all places are taken. `destroy` refuses to remove the main environment while previews exist, because the
list of them would go with it.

**Who creates it.** `preview up` or `preview sync`, with Thanos's own credential, not the CI/CD deploy job: creating a stack needs permission to
create roles, networks and databases, which the deploy job must not have. On AWS the image comes from the deploy job, which
stores every checked pull request build in the product's image store (section 4a) before it waits for its turn.
`preview up` finds it there by commit and runs it by digest.

**On Google Cloud** a preview is the same stack with these differences:

- It uses the VPC connector and the private services connection of the product's main environment instead of its own. Previews
  exist only while the main environment does.
- Its database has a random ending in its name, because Google keeps the name of a deleted database for a while and a pull
  request can get a preview twice.
- Its app runs code nobody has approved, in the project's network. Its account may connect to its own database only. Other
  databases of the project are in reach of the network and are protected by their passwords.
- After it is removed, the image of the pull request stays for up to 14 days. The image store and the account of the build job
  stay when previews are turned off; they cost next to nothing and may be deleted by hand.
- It costs about **$0.02 an hour, $0.40 a day** while nobody uses it: one `db-f1-micro` database with 10 GB; Cloud Run costs
  nothing when idle. This is an estimate from us-central1 list prices; check it against current prices.

**One command keeps them right.** It needs no decision, so no agent:

```sh
node thanos/cli.ts preview sync --product <id> --repo <owner/repo> --allow-real-cloud
```

It removes the previews of closed pull requests and those past their age, then gives each open pull request that has a finished
build its own, oldest first, while there are places, and posts each on its pull request. Running it again changes nothing.

- A version whose deploy failed is not tried again; a new commit is. A preview that reached its age comes back only with a new
  commit. With previews off, `sync` only removes.
- When GitHub does not give the whole list of open pull requests, it stops and removes nothing, and it asks about each pull
  request before it removes its preview. `preview sweep` still removes by age. A repository other than the CI/CD job's is refused.
- It exits 1 when a preview could not be made or removed, or its deploy failed.
- It needs the record of the CI/CD job with its repository, and stops before it removes anything when that is missing. Without the
  other earlier records it applies and deploys what exists once more. On a factory the portal has all of them.
- Run one at a time for a product. Creating a preview takes about 10 to 15 minutes.

**What works now, and what remains.** `preview config`, `up`, `down`, `list`, `sweep` and `sync` work on the local fake (not
`sync`), on AWS and on Google Cloud (both with stand-in tools only, not yet in a real account). Remaining:

1. **Nothing in this repo runs `preview sync` by itself.** Run it on a schedule where Thanos's credential is, at least hourly,
   for example from cron or a scheduled factory run. Until then a preview of a closed pull request, or one past its age, stays.
2. With previews on, the AWS deploy job still also deploys pull requests to the main test environment, in turns.
3. Tessa's run does not choose `pr-<number>` by itself; the caller passes `--environment`.

## 6. How Tessa picks up that URL

`node qa/src/environment-cli.ts --product <product> --story <story.md> --repo <org/repo> --pr <n> --head-sha <sha>`
(`qa/src/environment.ts`):

1. Asks Thanos to refresh the deployment record (`thanos deployment --product <id> --refresh`), then reads it. If the
   refresh fails, the record on this machine is used, and a refusal below says the refresh failed. After the result is
   written, and also when the checks fail or throw, she releases the pull request's turn in the environment
   (`thanos turn release`). A Thanos without these commands is used as before.
2. Refuses to pass, and says why, when:
   - no environment record exists for the product ("no test environment is recorded for product X");
   - no deployment is recorded, or the last deploy failed;
   - the deployed SHA is not the pull request head SHA ("the test environment runs <sha>, not the head <sha>");
   - the URL does not answer;
   - the running build's health check reports a commit (`sha`) different from the pull request head, even when
     the record names the head ("the running build reports commit <sha>").
3. Otherwise runs her Playwright browser checks for the story's UI acceptance criteria against that URL, with
   the environment's host on the allow-list and `target_kind` `non-prod`. The browser and the checks reach no other host.
   A private or loopback address is accepted only for the local cloud, or with `--allow-private-network`
   ([`process/qa-browser.md`](../process/qa-browser.md), "Safety"). The address of the environment recorded for the product
   is accepted whatever its name, `prod` included; `--production true` refuses it, and any other environment or address keeps
   the rule for names.
4. Runs an **integration check** against the database-backed app: the app's health endpoint must report the
   database reachable, and a record written through the app (the UI in the browser, or its API) must be read
   back afterwards, which only works if the build is really connected to its database.
5. Returns one contract `qa-result` with pass or fail per acceptance criterion, plus the integration check,
   naming the environment URL and SHA it tested. Flo gates on that result.

On a factory (section 2) she reads both records from the Product Portal for each run and releases the turn there. When the
portal does not answer, she tests nothing and every criterion fails with that reason.

A CI/CD job cannot reach the portal. When the portal's record is not about the pull request head, she looks at the newest
commit status `thanos/deploy/<environment>` on that head. She tests the address it names, with every check above, when the
status is a success, less than 60 minutes old (the length of a turn), newer than the portal's record, and posted by the GitHub
App recorded for the CI/CD job. A status from a workflow or another app is ignored. This needs `GITHUB_TOKEN` or `GH_TOKEN`.

### Tessa's test infrastructure

- `node qa/src/setup.ts` installs the Playwright Chromium browser and its system dependencies as part of
  setup, checks that the browser launches, and records the result in `tessa/setup.json` in the state
  directory. Nobody runs `npx playwright install` by hand.
- Readiness (section 7) reports whether that setup has run and the browser launches.

## 7. How setup and readiness report Thanos and Tessa honestly

`node thanos/cli.ts readiness [--product <product>]` (`thanos/src/readiness.ts`) reports two items in the same
shape as the portal's fleet readiness list (label, state, detail):

| Item | States |
|---|---|
| Thanos cloud credentials and environment | **Ready**: an environment is recorded, the credential reference resolves and the cloud accepts it. **Not configured**: no environment is recorded, or Thanos may not create and deploy there (section 3), with the reason. **Not reachable**: an environment is recorded but the credential is missing or refused, with the reason. **Not checked**: the check could not run. |
| Tessa Playwright and test infrastructure | **Ready**: Tessa's setup ran and the browser launches. **Not set up**: setup has not run or the browser does not launch, with the reason. Also says whether a test environment deployed by Thanos is recorded for the product. |

It never reports **Ready** for something it did not check.

### Guided setup records the environment

Guided setup in the Product Portal chat ([guided-setup.md](guided-setup.md), "Thanos environment questions for a
product") asks a fleet admin where Thanos should create a product's infrastructure. Once the fleet's cloud is connected (section 2)
it asks nothing when a product is added. A fleet admin can still choose an environment for one product:
the fleet default cloud, region and environment or the product's own; the AWS account or GCP project; which
credential Thanos uses, offered as the reference forms in section 1 for that cloud; on AWS, who may reach it; and whether
its data is protected (section 3). Every answer is a button or a
labelled name field. It writes the same record `env set` writes, with the same validation, secret refusal (the
value is never repeated), cloud-specific reference check, and refusal to move a product whose infrastructure
exists. **Set up later** writes nothing, and readiness then shows **Not configured** for that product.

### The portal readiness list

The portal readiness list (guided setup) shows these two items from the real checks:

- **Thanos cloud credentials and environment:** for the fleet's test product (`fleet-test-product`, made by the
  fleet admin from the saved new-product guidelines; docs/guided-setup.md, "The fleet's test product"), the same
  check as `thanos readiness --product fleet-test-product`, named as the fleet's test product. The item is
  **Not configured** while the test product has not been created or has no environment recorded; otherwise
  Thanos's own state for it (**Ready**, **Not reachable** or **Not checked**). A `keymaster:` credential is delivered only to
  Thanos's own runs, so the portal does not try it. The item is then **Ready** when Thanos reported that he created the
  infrastructure after this account and credential were recorded, **Not reachable** when he reported that he could not, with
  his reason, and **Not checked** while he is at it or has reported nothing, with what has to happen
  ([whats-left.md](whats-left.md), "Connect the cloud account").
- **Tessa Playwright and test infrastructure:** Tessa's recorded setup state (`tessa/setup.json`), **Ready**,
  **Not set up**, or **Not checked** when the state cannot be read, plus whether a test environment deployed by
  Thanos is recorded for the fleet's test product.

The portal uses the state directory `BCL_FLEET_STATE_DIR` (default `.bcl-fleet-state/`), the same as these
commands.

### Tessa's skills use the environment run

Tessa's QA skill (`skills/qa`) runs her against the test environment Thanos deployed for the product, through
the environment run in section 6 (`node qa/src/environment-cli.ts`), not against a preview URL given by hand.
When no environment or deployment is recorded, the deploy failed, or the recorded or running commit is not the
pull request head, the result fails every criterion and says why. Her browser skill (`skills/qa-browser`) runs
the checks against that recorded URL. Tessa's combined runner (`node qa/src/tessa-cli.ts`) takes `--product <product>`
and then uses the environment run instead of `--target-url`, and prints Flo's gate decision on that result.

## GA gap 6 build (December 20, 2026)

Built to sections 4a, 4b and 4c, and run on the build machine:

- **PostgreSQL sample and local fake.** `thanos/sample-product/` now stores notes in PostgreSQL through `DB_HOST`,
  `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`, and has a `Dockerfile` (Node 22, port 8080). The local cloud fake
  creates a PostgreSQL cluster per product environment. Run for real: `env set`, `apply` (PostgreSQL cluster on
  127.0.0.1), `deploy` of the sample recorded `deployed` with `"engine": "postgres"`; the note was read back from
  PostgreSQL with `psql`; Tessa's environment run (`qa/src/environment-cli.ts`) passed both browser criteria and the
  database integration check against that deployment. A build copied without `node_modules` had its packages
  installed by the deploy and ran. `destroy` stopped the cluster and removed it. With the PostgreSQL programs
  missing, `apply` failed plainly and said so. The Docker image was not built: the build machine has no Docker.
- **CI/CD job and permissions.** `thanos cicd --create` and `--status` exist. Run for real on the local fake: the job
  was recorded and `--status` reported it. AWS and GCP refused without `--allow-real-cloud`. With fake `aws` and
  `gcloud` programs that record their calls, `--create` made the expected calls: on AWS the CodeBuild role, its
  policy, the project and the webhook; on GCP the build service account, five permission grants and the trigger.
  No CodeBuild project or Cloud Build trigger has been created on a real cloud.
- **Deploy record on the pull request.** `thanos deploy --pr <n> --repo <owner/repo>` posts the record. Run against a
  local fake of the GitHub API: a deploy posted commit status `thanos/deploy/test` `success` and a comment; a later
  failed deploy posted `failure` and updated the same comment; with no GitHub credentials the deploy was recorded
  and the result said the pull request was not posted and why. Not yet posted on a real pull request with
  Thanos's GitHub App.

## Deployment safety build (December 27, 2026)

Sections 2, 3, 4a, 5a and 5b were built and checked with stand-in tools only; nothing was created in a real account.
`thanos/test/trust-boundary.test.ts` and `handoff.test.ts` cover 4a, `own-resources.test.ts` 2 and 3, `turns.test.ts` 5a
and `previews.test.ts` 5b. Outside the test suite, the real AWS CLI was run against a local stand-in server for
`cicd --create` and for the turn record, `crane` against a local registry, and Terraform for moving state between
backends. Not checked: the webhook and rule in a real AWS account, CodeBuild's record of a real pull request build, and
the Terraform for GCP with its providers.

## What is verified

Run on December 20, 2026 on the build machine, on this branch:

- **Local cloud fake, for real:** recorded a `local` environment for a product, planned it, applied it (loopback
  port, SQLite database, builds directory, Node hosting), deployed the sample database-backed notes website
  (`thanos/sample-product/`), and the deploy recorded the URL, SHA and database health. Tessa's setup installed
  and launched Playwright Chromium. Tessa read the recorded URL, passed both browser acceptance criteria and the
  database integration check (health reports the database reachable; a note added through the UI survived a
  reload and was read back from the API). Notes persisted across a second deploy.
- **Refusals, for real:** with no environment, no deployment, a failed deploy, or a deployed SHA different from
  the pull request head, Tessa failed every criterion and said why. A build whose database was unreachable was
  recorded as a failed deploy.
- **GCP, dry run against the real project `submind-matrix`:** `plan` ran `terraform plan` with the signed-in
  gcloud account and reported 12 resources to create. Nothing was created.
- **AWS, local only:** the AWS credentials on the build machine were refused (`InvalidClientTokenId`), so `plan`
  generated the CloudFormation template and validated it as JSON locally. AWS itself did not validate it.
- **Not run:** no real `apply`, `deploy` or `destroy` on AWS or GCP; no CodeBuild or Cloud Build deploy.

## Review fixes (December 20, 2026)

An independent review of PR #116 re-ran the local cloud fake end to end and fixed these defects, docs first:

- Tessa passed when the site on the recorded URL was running a different commit than the record named. Tessa now
  reads the commit the running build reports on `/health` and fails when it is not the pull request head. Thanos's
  deploy also records a failure when the running build reports a different commit than the one being deployed.
- A record changed on disk, or a `--product` with a path, could make `destroy` on the local fake delete outside the
  state directory. Records and product ids are now checked every time they are read.
- `deploy` on AWS or GCP without `--allow-real-cloud` recorded a failed deploy instead of refusing when the
  infrastructure did not exist yet. It now refuses first.
- `env set` could move a product to another cloud or environment while its infrastructure existed, leaving it behind.
  It now refuses until that infrastructure is destroyed.
- On GCP, Cloud Run ran as the default service account with no permission to read the database password secret.
  It now runs as its own service account with Secret Manager accessor and Cloud SQL client roles.
- Every GCP product environment used the same connector range `10.43.0.0/28`, and each owned the shared private
  services connection on the default VPC. Each now gets its own range, and the connection is kept on destroy.
- The GCP stack now enables the APIs it needs, and AWS and GCP create the state bucket the CI/CD specs use.
- The Cloud Build deploy step ran in `node:22`, which has no gcloud. It now runs in the Cloud SDK image with Node 22.
- A cloud deploy was recorded as deployed when health did not report the database reachable. It now fails, as the
  local fake already did.
- `plan` exited 0 when the cloud rejected the template or the plan failed. It now exits 1.

Still not run: any real `apply`, `deploy` or `destroy` on AWS or GCP, and any CodeBuild or Cloud Build deploy.

## Independent review of PR #124 (December 20, 2026)

An independent review re-ran #124 on `main` at `aad1027` and found these defects, fixed docs first:

- The CodeBuild role could not finish the deploy its own build spec runs: that deploy lists the service's
  tasks, describes the task and reads its network interface to find the test environment URL, and the role had
  none of those permissions. The role now has them. The docs also said the role may "use the network
  interfaces a VPC build needs", which the role never had and the project does not need.
- The GCP docs said the build service account gets "Cloud Build builder"; the code grants log writer on the
  project.
- The Cloud Build trigger was created with `--build-config` pointing at the generated file in the state
  directory. `--build-config` is a path inside the repository, so the trigger would not find it. It now uses
  `--inline-config`, which takes a local file.
- When the Cloud Build trigger could not be created, `--create` still reported `created` and exited 0. When the
  CodeBuild webhook could not be created, it still reported `created` or `updated`. Both now report `failed`.
  `--status` on GCP exited 0 and said `exists` while saying the trigger is missing; it now reports `missing`.
- When the GitHub API could not be reached, `deploy --pr --repo` printed only `fetch failed`, exited 1 and did
  not show the deploy result. It now reports the deploy and says the pull request was not posted and why.
- When listing the pull request's comments failed, Thanos posted a new comment and said it was posted, which
  could leave two deploy comments. He now leaves the comment unposted and says why.

### CI/CD deploys and `--pr` without `--repo` (December 20, 2026)

The independent review of #124 left two items open. The intended behavior is in section 4b:

- The generated CI/CD specs ran `deploy` without `--pr` or `--repo`, so a deploy made by the CI/CD job
  never posted its record on the pull request. They now pass the repository and pull request the CI system
  knows, and a push build looks up the open pull request for its commit.
- `deploy --pr <n>` without `--repo` skipped posting without saying so. It now says in the result that the
  pull request was not posted because `--repo` was not given.

## Independent review of PR #127 (December 20, 2026)

An independent review re-ran #127 at `1b104c9` on the local cloud fake, a fake GitHub API and fake `aws` and
`gcloud` programs. The fixes for the CodeBuild task permissions, the docs, `--inline-config`, failed trigger
or webhook reporting, GCP status, an unreachable GitHub, unreadable comments, CI/CD posting and `--pr` without
`--repo` behaved as section 4 describes. It found two defects, fixed docs first (intended behavior in 4b):

- A push build posted the deploy record on an open pull request whose head was a different commit, because
  GitHub's commit-pulls endpoint lists pull requests associated with the commit, not only those whose head it
  is. The lookup now keeps only open pull requests whose head commit is the deployed commit.
- The CI/CD job had no GitHub credentials: neither the CodeBuild project nor the Cloud Build spec gave the
  build Thanos's GitHub App credentials, and the CodeBuild role and build service account could not read a
  secret holding them. A CI/CD deploy therefore always reported that the credentials were not available and
  posted nothing. `cicd --create` now gives the job the credentials by reference to a secret, and says so when
  it does not.

## Credentials held in Keymaster (December 21, 2026)

GA intent map, Epic 4 "Let Thanos create cloud infrastructure", demo "Use credentials held in Keymaster":
"On a factory, Thanos's cloud credential lives in Keymaster, so he must be able to use it without anyone copying
secrets." Demo line: "Record a product environment with a keymaster: credential reference and run thanos check."
Observable: "Record an environment whose credential reference is keymaster:<agent>/<name>, run node thanos/cli.ts
check, and see the credential resolved by the factory harness and accepted by the cloud, reported Ready, instead of
Not checked." Acceptance: "A keymaster: reference is resolved at run time." and "No secret value is printed or
recorded."

### An AWS role, not lasting keys (December 28, 2026)

A stored access key works until someone removes it, so a mistake that shows it is expensive. The value of
`keymaster:<thanos>/aws-role` is a role, which Thanos assumes for one hour at a time (`sts assume-role`):

| Value in Keymaster | What happens |
|---|---|
| `{"role_arn": "arn:aws:iam::<account>:role/<name>"}` | The machine's own AWS identity assumes the role, for example the role of the factory's task. The role's trust policy must allow that. Nothing secret is stored. **Use this where the machine has an identity.** |
| The same with `aws_access_key_id` and `aws_secret_access_key` | These keys assume the role and are used for nothing else. Give their user only `sts:AssumeRole` on that role. |
| Either, with `external_id` | Sent with the request, for a role that asks for one. |
| `aws_access_key_id`, `aws_secret_access_key` and `aws_session_token` | Temporary already, so used as they are. |
| `aws_access_key_id` and `aws_secret_access_key` alone | **Refused**, with what to store instead. This worked before December 28, 2026: replace the value in Keymaster. |

- Programs Thanos starts get only the temporary keys. The delivered value and the machine's own AWS sign-in are taken out of
  their environment, so nothing falls back to them.
- GovCloud and China roles are assumed in their own part of AWS.
- An `apply` that is still waiting after an hour can stop with an expired token. CloudFormation goes on; run `apply` again.
- The CI/CD jobs on AWS never had keys: each runs with the role of its own project (section 4a).
- `aws-profile:` and `env:` are for a person's own machine and use what is there. A profile can name a role too.

### What is on `main` today

On `main` at `4999ba4`, run on December 21, 2026 at about 4:30 PM MST: a product environment for `pantry-list` was
recorded on AWS with credential reference `keymaster:thanos/aws-role`. `node thanos/cli.ts check --product
pantry-list` answered `"status": "not-checked"` with "credential reference keymaster:thanos/aws-role is held in
factory Keymaster; it is injected into Thanos at run time by the factory harness, which this command cannot read",
and exited 1. `node thanos/cli.ts readiness --product pantry-list` reported Thanos as **Not checked**. A GCP
environment with `keymaster:thanos/gcp` answered the same way. The environment record itself holds only the
reference.

### What Keymaster is, and the decision

Keymaster is the Agent Factory's credentials API (BeerCanLabs/agent-factory `packages/control-plane/src/credentials.ts`,
library `packages/keymaster`; [access/secrets.md](../access/secrets.md)). Operators paste a value in the console or
write it with `POST /api/v1/keymaster/agents/<agent>/credentials/<name>`. That API is write-only: it lists which
credentials are present, but no route ever returns a value. So Thanos cannot, and must not, read a credential out of
Keymaster over HTTP.

The factory harness delivers a credential held in Keymaster by putting it into the environment of the agent's run.
On the factory's Docker and process runtimes the agent's declared secrets are bound into the run's environment under
their secret names; on ECS and Cloud Run the task or service definition injects them from Secrets Manager (AWS) or
Secret Manager (GCP) as environment variables named after the secret, uppercased with every character other than a
letter, digit or underscore replaced by `_` (agent-factory `packages/property-manager`). This repo has no Keymaster
interface of its own, and none is added that reads values.

Decision:

1. `keymaster:<agent>/<name>` means the credential stored in the factory Keymaster under the name `<name>`, for the
   factory agent `<agent>` (normally `thanos`). The record keeps only this reference.
2. Thanos reads it where the factory harness delivers it: from its own process environment, in the variable named
   `<name>` as written, or the variable named by `<name>` uppercased with every character other than a letter, digit
   or underscore replaced by `_` (so `aws-role` is read from `aws-role` or `AWS_ROLE`). Thanos does not call the
   Keymaster API and never asks for a value to be copied anywhere.
3. The value is used in memory only and passed only to the cloud CLI child process environment:
   - AWS: the value is a JSON object that names **a role to assume** (see "An AWS role, not lasting keys" below). The
     role's temporary keys become `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` for the AWS CLI.
   - GCP: the value is a Google OAuth access token for the service account Thanos uses, or a JSON object with an
     `access_token` field. It becomes `CLOUDSDK_AUTH_ACCESS_TOKEN` for gcloud and `GOOGLE_OAUTH_ACCESS_TOKEN` for
     Terraform, which both accept it without a file. A service-account key file is not accepted in this change,
     because gcloud and Terraform read a key only from a file, and writing the key to a file would store the secret.
4. For a GCP credential delivered this way, `check` asks the project directly (`gcloud projects describe`), because
   `gcloud auth list` lists no account when gcloud uses an access token from the environment.
5. When the credential was not delivered (neither variable is set or non-empty), for example because Thanos is not
   running inside a factory run, or the factory did not deliver it because it is missing or refused, `check` reports
   **not reachable** with the reason, naming the reference and the variable names it looked for, and readiness reports
   **Not reachable**. When the delivered value is not in a form Thanos can use, `check` reports **not reachable** and
   says which form is expected, without repeating the value. When the cloud refuses the credential, `check` reports
   **not reachable** with the cloud's reason. A `keymaster:` reference is never reported **Not checked** because it is
   held in Keymaster; **Not checked** stays only for a cloud CLI that is not installed where Thanos runs.
6. Secret values are never printed, logged, recorded or written to a file. Output names the reference and the
   variable names only. Any delivered value, and any part of an AWS JSON value, that appears in cloud CLI output is
   replaced with `[redacted]` before it is shown or recorded, even when it does not look like a known secret shape.
   Review of this change (December 21, 2026): a cloud can echo a credential in an encoded form rather than as written.
   When a delivered value, or a part of an AWS JSON value, appears in cloud CLI output URL-encoded (percent-encoded,
   with `%XX` in either letter case, or with a space as `+`) or JSON-escaped (as inside a JSON string, for example a
   `"` for a quote), it is also replaced with `[redacted]`. A truncated echo that shows only part of a value is
   covered only where the part is a whole field of the AWS JSON value.
7. Every Thanos command that runs a cloud CLI (`check`, `plan`, `apply`, `deploy`, `destroy`, `cicd`) resolves a
   `keymaster:` reference the same way. The other reference forms behave as before.

### After, on this branch

On this branch, run on December 21, 2026 at about 4:33 PM MST, in the same way, with fake `aws` and `gcloud` programs
standing in for the clouds and a local stand-in for the factory harness that delivers the credential into the
environment of the Thanos command. No real cloud credential or real cloud was used.

- AWS, `pantry-list` with `keymaster:thanos/aws-role`, delivered in `AWS_ROLE` as a JSON object with
  `aws_access_key_id` and `aws_secret_access_key`: `node thanos/cli.ts check --product pantry-list` answered
  `"status": "reachable"`, "AWS accepts the Keymaster credential keymaster:thanos/aws-role delivered by the factory
  harness", and exited 0, where `main` at `4999ba4` answered `not-checked`. Readiness reported Thanos **Ready**,
  where `main` reported **Not checked**.
- AWS, the same reference not delivered: `check` answered `"status": "not-reachable"`, "credential reference
  keymaster:thanos/aws-role is held in factory Keymaster, but the factory harness did not deliver it into the
  environment where Thanos runs (looked for aws-role or AWS_ROLE); Thanos uses it only where the factory harness runs
  him", and readiness reported **Not reachable**.
- AWS, delivered but refused by the cloud, with the fake cloud echoing the secret in its error: `check` answered
  `not-reachable`, "AWS refused the Keymaster credential keymaster:thanos/aws-role delivered by the factory harness:
  ... key [redacted]".
- AWS, delivered as a value that is not AWS keys: `check` answered `not-reachable` and said which form is expected,
  "the value is not repeated".
- GCP, `pantry-gcp` with `keymaster:thanos/gcp`, delivered in `GCP` as an access token: `check` answered
  `reachable`, "GCP accepts the Keymaster credential keymaster:thanos/gcp delivered by the factory harness for project
  my-project-1", and readiness reported **Ready**. Not delivered, readiness reported **Not reachable**.
- The environment records still hold only the reference. No fake secret value appeared in any command output or in
  any file in the state directory.
- `plan` for the AWS product with the reference delivered reported the credential reachable and asked CloudFormation;
  not delivered, it reported not reachable and checked the template locally only.

The Thanos tests add 5 cases (`thanos/test/keymaster.test.ts`), and all 5 fail on `main` at `4999ba4`. One portal
test (`portal/test/thanos-env-setup.test.ts`) expected a `keymaster:` reference to be **Not checked**; it now expects
**Not reachable** with the reason. On this branch, run one suite after another as user id 1000 between 4:39 PM and
4:43 PM MST, the portal suite passed 738 of 738, installer 124 of 124, fleet 73 of 73, QA 30 of 30 and Thanos 30 of
30, and the portal, installer and QA typechecks passed. An earlier run at 4:33 PM MST had the one portal test above
failing.

Still open:

- Not run inside a real factory run or against a deployed factory. The delivery is the factory's own behavior
  (agent-factory `packages/property-manager`), and it was stood in for locally by setting the variable. The factory
  delivers only the secrets an agent declares, and the fleet definition does not declare a cloud credential for
  Thanos, so on a real factory the Keymaster secret named in the reference must be declared for Thanos's agent before
  the harness delivers it.
- On GCP only an access token is accepted, not a service-account key (decision 3).


### Review, December 21, 2026

An independent review of this branch at `ace483c` found one defect: when the cloud refused a delivered credential and echoed it
URL-encoded or JSON-escaped, the encoded value appeared in Thanos output instead of `[redacted]`. With fake `aws`, `gcloud` and
`terraform` programs, an AWS secret containing `/`, `+`, `=`, a space and a quote, echoed URL-encoded by the fake cloud, appeared
URL-encoded in the output of `check`, `readiness`, `plan`, `apply`, `cicd --create` and `cicd --status`; the same happened for a GCP
access token echoed URL-encoded by `check`. The docs for the fix were committed first (`354e53c`), then the code (`3c242d9`): Thanos now
remembers the URL-encoded and JSON-escaped forms of each delivered value and of each part of an AWS JSON value, and replaces them with
`[redacted]` too. The review test `thanos/test/keymaster-encoded.test.ts` fails on `ace483c` and passes on `3c242d9`.

On `3c242d9`, rerun the same way: the encoded echoes are now `[redacted]` in every command above, and no fake secret value, plain or
encoded, appeared in any command output or in any file in the state directory. Delivered under `AWS_ROLE` or as written under `aws-role`,
the AWS credential was resolved and reported Ready; the as-written name with a hyphen is visible only when `node` is the real Node binary,
because the `/usr/local/bin/node` on the review machine is a `dash` shell shim that drops such names before Node starts. Plan, apply,
deploy, destroy and cicd used the delivered credential. When a `keymaster:` credential was not delivered or unusable, and the machine had
its own cloud credentials, none of these commands called the cloud, where on `main` at `4999ba4` deploy and destroy called it with the
machine's own credentials. Non-keymaster references (`aws-default`, `aws-profile:`, `env:`, `gcp-default`, `gcp-account:`, including an
`env:` reference whose variables are missing) behaved as on `main` in every command.

The suites, run one after another as user id 1000 on `3c242d9` between 5:39 PM and 5:43 PM MST: portal 738 of 738, installer 124 of 124,
fleet 73 of 73, QA 30 of 30, Thanos 31 of 31, and the portal, installer and QA typechecks passed.

## Thanos's cloud credential declared for the factory harness (December 21, 2026)

This closes the gap left open by [PR #171](https://github.com/BeerCanLabs/bcl-fleet/pull/171) ("Credentials held in
Keymaster" above, "Still open"): PR #171 made Thanos read a `keymaster:<agent>/<name>` credential from its own process
environment, in the variable `<name>` as written or `<name>` uppercased, but the fleet definition did not declare a
cloud credential for Thanos, and the factory delivers only the secrets an agent declares. So on a real factory the
Keymaster secret named in the reference would not be delivered into Thanos's environment.

### What the factory does (read on December 21, 2026)

Read from BeerCanLabs/agent-factory `main` at `acd51dbf`, and from read-only calls to the deployed factory
(`factory agents --json`, `GET /api/v1/keymaster/agents/<id>/credentials`) at about 6:40 PM MST:

- **Declared secrets.** An agent declares its static credentials in its registry record (`requires`, and `ungated` /
  `gated`). Keymaster lists only declared credentials: `GET /api/v1/keymaster/agents/<id>/credentials` answers
  `{ agentId, summary, credentials: [{ name, status, ... }] }`. A value can be stored only for a declared name:
  `POST /api/v1/keymaster/agents/<id>/credentials/<name>` answers 404 `undeclared_credential` for a name the agent
  does not declare. Credential names are ENV-style: `^[A-Z][A-Z0-9_]{0,127}$`.
- **Delivery.** On the Docker runtime the agent's ungated declared secrets are bound into the run environment under
  their names. On ECS the agent's task definition injects its declared secrets (`requires`) from Secrets Manager as
  environment variables named after the secret, uppercased; on Cloud Run the service injects them from Secret Manager
  the same way. On every runtime a declared secret that is missing stops the run before it starts
  (`PRE_FLIGHT_MISSING_SECRET`, HTTP 412).
- **Where declarations come from.** Only registration from a repository (`POST /api/v1/registry/agents`, from
  `cartridge.secrets` or `body.secrets`) sets an agent's declared secrets. The fleet's agents are created from a
  configuration (`POST /api/v1/agents`), which sets `requires: []`, `ungated: []`, `gated: []`. A configuration
  agent cannot be registered again (409 `configuration_agent`), and its settings
  (`PUT /api/v1/agents/<id>/settings`) hold only soul, roles, memory, timezone, facts and runtime. So the factory API
  has no route that adds a declared secret to an agent created from a configuration.
- **Deployed factory.** Thanos there (`beercanlabs-ops-leader`, created from a configuration) has `requires: []`, and
  its Keymaster credentials list is empty (`summary.total` 0). Higgins, registered from its repository, lists its
  declared credentials (`REFERRAL_MAKER_USERNAME`, `REFERRAL_MAKER_PASSWORD`, ...).

### Intent

1. **Fleet definition.** Thanos's role in the fleet definition (`installer/src/definition.ts`, published as
   `installer/artifacts/fleet-definition-0.1.0.json`) declares, next to his GitHub App references, his cloud
   credential references, names only:
   - `AWS_ROLE`, cloud `aws`: the credential a product environment on AWS names with `keymaster:<thanos>/aws-role`.
     The factory delivers it as the variable `AWS_ROLE`, which Thanos reads for that reference (#171).
   - `GCP`, cloud `gcp`: the credential a product environment on GCP names with `keymaster:<thanos>/gcp`, delivered
     as `GCP`.
   The names are ENV-style, as the factory requires. A definition saved by an earlier install, which does not list
   them, is read with them added.
2. **Install, upgrade and status** read, for Thanos, which secrets the factory says he declares (his registry record)
   and which declared credentials Keymaster lists with their status. For each cloud credential of the factory's cloud
   (both when the factory cloud is unknown), they report one of:
   - **declared and stored**: Thanos declares the name and Keymaster has its value. The factory harness delivers it
     into Thanos's runs, where `thanos check` reads it for the matching `keymaster:` reference.
   - **declared, not stored**: Thanos declares the name but no value is stored. An open step: a person with
     `credentials.agent.set` stores the value in Keymaster for Thanos. Until then Thanos's runs do not start, because
     a declared secret that is missing stops the run.
   - **not declared**: the factory does not list the name among Thanos's declared secrets. An open step that says so,
     and says the factory API has no route to declare a secret on an agent created from a configuration, so the value
     cannot be stored in Keymaster for Thanos and the harness does not deliver it. Nothing is written to the factory
     for it, and the install does not fail.
   - **could not confirm**: the factory did not answer the reads.
   The report names the reference, the Keymaster name and the state; it never reads or prints a value. The
   one-command install (`node fleet/cli.ts`) prints the same lines. `--json` includes them.
3. The environment record still holds only the reference `keymaster:<agent>/<name>`. Thanos still resolves it only
   from its own process environment, as #171 built it.

### Before, on `main` at `f6ad28e`

On `main` at `f6ad28e`, run on December 21, 2026 at 6:44 PM MST, with `node fleet/cli.ts` and then
`factory fleet status` against a local factory fake that reports AWS and answers Keymaster in the real factory's
shapes: Thanos's role in the fleet definition listed only his GitHub App references (`github-app-thanos-id`,
`github-app-thanos-private-key`). Neither the install nor status said anything about Thanos's cloud credential in
Keymaster, whether Thanos declares `AWS_ROLE`, or whether the harness can deliver it. When the fake Thanos declared
`AWS_ROLE` and it was stored, status listed `AWS_ROLE` among `acme-thanos`'s Keymaster references, with no meaning
attached.

### After, on this branch

On this branch at `4e4ceb9`, run the same way at 6:44 PM MST:

- The fleet definition, built and published, lists `AWS_ROLE` and `GCP` in Thanos's `secretRefs`, after his GitHub App
  references.
- Install on the AWS fake: the report says "Thanos cloud credentials in Keymaster (factory in AWS):", then
  "not declared  acme-thanos  AWS_ROLE  keymaster:acme-thanos/aws-role: acme-thanos does not declare AWS_ROLE on the
  factory, so the value cannot be stored in Keymaster for him and the factory harness does not deliver it; the factory
  API has no route that declares a secret on an agent created from a configuration", and "open step: 1 Thanos cloud
  credential(s) not delivered by the factory harness yet." The install made no write to Keymaster.
- Status on the same fake said the same. With the fake Thanos declaring `AWS_ROLE` and no value stored, status said
  "declared, not stored" and that his runs do not start until it is stored. With the value stored, status said
  "declared and stored  acme-thanos  AWS_ROLE  keymaster:acme-thanos/aws-role: acme-thanos declares AWS_ROLE and
  Keymaster holds its value; the factory harness delivers it into his runs as AWS_ROLE, where thanos check reads it
  for keymaster:acme-thanos/aws-role".
- On a fake that reports GCP, the install reported `GCP` (`keymaster:acme-thanos/gcp`) and not `AWS_ROLE`. When the
  factory cloud was unknown, status reported both.

The installer tests add 6 cases (`installer/test/thanos-keymaster-secret.test.ts`); all 6 fail on `main` at
`f6ad28e`. One existing installer test (`installer/test/one-install.test.ts`) expected Thanos's `secretRefs` to be
exactly his two GitHub App references; it now expects those two followed by `AWS_ROLE` and `GCP`.

Read-only on the deployed factory, at 6:44 PM MST, with this branch's reader: Thanos there
(`beercanlabs-ops-leader`) declares no secrets (`requires` is empty) and Keymaster lists no credentials for him, so
he would be reported "not declared".

The suites, run one after another after `npm ci`, as user id 1000, on `4e4ceb9` between 6:44 PM and 6:48 PM MST:
installer 143 of 143, Thanos 31 of 31, fleet 73 of 73, portal 743 of 743, QA 30 of 30, and the installer, portal and
QA typechecks passed.

Still open:

- The factory API has no route that declares a secret on an agent created from a configuration, which is how the
  fleet's agents are created. So this change declares the names in the fleet definition and reports the factory's
  state, but on a real factory Thanos still does not declare `AWS_ROLE` or `GCP`, and the harness still does not
  deliver them, until the factory can declare a secret on a configuration agent (a factory change) or Thanos's agent
  is given the declaration some other way the factory supports.
- A product environment may record a `keymaster:` reference with another `<name>`. Only `aws-role` and `gcp`, the
  names used in "Credentials held in Keymaster", are declared and reported.
- Nothing was run inside a real factory run.

### Review of PR #173: a failed Keymaster read reported as "declared, not stored" (December 21, 2026)

The independent review of PR #173 at `afa6ea2` ran `factory fleet status` and `factory fleet upgrade` against a local
factory fake that answers in the real factory's shapes. When Thanos's registry record lists `AWS_ROLE` (or `GCP`)
among the secrets he declares, and the Keymaster credentials read
(`GET /api/v1/keymaster/agents/<id>/credentials`) fails with HTTP 401, 403, 404, 500 or 503, the report said
"declared, not stored" and counted an open step, even when Keymaster did hold the value. The intent above says
"could not confirm" when the factory did not answer the reads, and "declared, not stored" only when Keymaster
answered and has no value.

Intent: when Thanos declares the name (his registry record lists it) but the Keymaster credentials read failed or
was refused, the state is **could not confirm**, with a detail that says the Keymaster read did not answer, so
whether the value is stored is not known. It is not counted as an open step. When the registry record could not be
read but Keymaster answered, Keymaster's list decides as before, because Keymaster lists only declared credentials.
When neither read answered, the state stays "could not confirm".

Found on `afa6ea2`, at about 7:03 PM MST, with Thanos's fake registry record listing `AWS_ROLE` in `requires` and
`AWS_ROLE` stored in the fake Keymaster: with the Keymaster credentials read answering HTTP 403 or 500, status and
upgrade said "declared, not stored  acme-thanos  AWS_ROLE ... no value is stored in Keymaster for him" and
"open step: 1 Thanos cloud credential(s) not delivered by the factory harness yet", and `status --json` said
`declared-missing` with one open step. With the Keymaster read answering normally, the same setup said
"declared and stored".

Fixed on this branch: status, upgrade and install now say "could not confirm  acme-thanos  AWS_ROLE
keymaster:acme-thanos/aws-role: acme-thanos declares AWS_ROLE, but Keymaster did not answer which credentials it
holds for him, so whether the value is stored is not known" in that case, and count no open step; `status --json`
says `unconfirmed` with no open steps. Checked for Keymaster HTTP 401, 403, 404, 500 and 503, for status and
upgrade, and with the factory cloud unknown (both `AWS_ROLE` and `GCP` could not confirm). When Keymaster answers
and lists no value, the report still says "declared, not stored". When Thanos's record lists no declared secrets
(`requires: []`) and the Keymaster read fails, the report still says "not declared", because his record decides
that. The installer tests add one case for this; it fails on `afa6ea2`.

The suites, run one after another after `npm ci`, as user id 1000, on `87437ed` between 7:06 PM and 7:11 PM MST:
installer 144 of 144, Thanos 31 of 31, fleet 73 of 73, portal 743 of 743, QA 30 of 30, and the installer, portal and
QA typechecks passed.


## GCP service-account keys in Keymaster, and partial secret echoes (December 21, 2026)

This closes the two gaps left open by [PR #171](https://github.com/BeerCanLabs/bcl-fleet/pull/171) ("Credentials held
in Keymaster" above): on GCP, a `keymaster:` credential could only be an access token, not a service-account key
(decision 3 and "Still open"), and a cloud that echoed only part of a delivered secret could leak that part
(item 6: "A truncated echo that shows only part of a value is covered only where the part is a whole field of the
AWS JSON value").

### What is on `main` today

On `main` at `d4a3f39`, read on December 21, 2026 at about 8:20 PM MST:

- A GCP `keymaster:` credential delivered as a service-account JSON key (`"type": "service_account"`) is refused:
  `check` reports **not reachable**, "its value is not a Google access token (a service account key file is not
  used, because gcloud and Terraform would need it written to a file)".
- Redaction (`thanos/src/secrets.ts`) replaces a delivered value, its URL-encoded and JSON-escaped forms, each
  field of an AWS JSON value and its encoded forms, and known secret shapes. Any shorter piece of a delivered value,
  such as one line of a private key, the first or last part of a token, or a piece cut out of the middle, is not
  replaced.

### Intent

**1. A GCP `keymaster:` credential can be a service-account key or an access token.**

- Thanos decides the form from the delivered value:
  - A JSON object whose `type` is `service_account` is a service-account key.
  - A JSON object with an `access_token` field, or a value that is not JSON, is an access token, as before.
- A service-account key must have `client_email` and `private_key` as non-empty strings, and `private_key` must
  be an RSA private key in PEM form (PKCS#8 `BEGIN PRIVATE KEY` or PKCS#1 `BEGIN RSA PRIVATE KEY`). `token_uri`,
  when present, must be a string. Anything else is **not reachable**, "its value is not a usable Google
  service-account key (...)" naming what is missing or wrong, without repeating the value.
- From a usable key, Thanos mints a short-lived OAuth2 access token himself, the way Google's own libraries do:
  he builds a JWT with header `{"alg":"RS256","typ":"JWT"}` and claims `iss` = `client_email`,
  `scope` = `https://www.googleapis.com/auth/cloud-platform`, `aud` = the token endpoint, `iat` = now and
  `exp` = now + 1 hour, signs it with the key's `private_key` (RS256), and sends
  `POST <token endpoint>` with the form body
  `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=<JWT>`. The answer's `access_token` is the
  minted token.
- The token endpoint is the key's `token_uri`, or `https://oauth2.googleapis.com/token` when the key has none.
  Thanos sends the signed assertion only to `https://oauth2.googleapis.com/token`, or to an `http` or `https`
  address on this machine (`127.0.0.1`, `[::1]` or `localhost`), which is how tests stand in for Google. Any other
  `token_uri` is refused as not a usable key, so a key cannot make Thanos send its assertion to another host.
  For tests, the environment variable `BCL_THANOS_GCP_TOKEN_ENDPOINT` replaces the endpoint with a local stand-in.
- The minted token is used exactly as a delivered access token is: `CLOUDSDK_AUTH_ACCESS_TOKEN` for gcloud and
  `GOOGLE_OAUTH_ACCESS_TOKEN` for Terraform, in the child process environment only. The key is never written to a
  file. The token is minted once per Thanos command and reused by every cloud CLI call in that command.
- Every Thanos command that runs a cloud CLI (`check`, `readiness`, `plan`, `apply`, `deploy`, `destroy`,
  `cicd`) uses the key the same way.
- When the token endpoint cannot be reached, answers with an error status, or answers without an `access_token`,
  the credential is **not reachable**: `check` says "GCP did not give an access token for the service-account key
  in the Keymaster credential <ref> ..." with the HTTP status or the network error, and readiness reports
  **Not reachable**. The endpoint's answer body is not repeated, because it can echo the request.
- When the private key cannot sign (for example it is damaged), the credential is **not reachable** with "the
  private_key of the service-account key could not sign", without repeating it.

**2. No fallback to the machine's own Google credentials.**

- For a GCP `keymaster:` reference, the child process environment never carries the machine's Google credentials:
  Thanos removes `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` and any
  `CLOUDSDK_AUTH_ACCESS_TOKEN` or `GOOGLE_OAUTH_ACCESS_TOKEN` the machine had, and points
  `GCE_METADATA_HOST` at `127.0.0.1:9` and `GCE_METADATA_IP` at `127.0.0.1`, where nothing answers, so gcloud and Terraform
  cannot pick up a service account from the metadata server or from `~/.config/gcloud` application default
  credentials. Only the delivered token, or the token minted from the delivered key, is given to them.
- When the key is missing, refused, unusable, or no token could be minted, Thanos does not run the cloud CLI at all.

**3. Redaction of full and partial secret echoes.**

Everything Thanos shows or records from a cloud CLI (stdout and stderr), and the deploy record posted on a pull
request, is scrubbed. For every delivered Keymaster value, Thanos remembers these **secret pieces**, in memory only:

- the delivered value itself, and each field of it that is a secret when it is a JSON object: for AWS
  `aws_access_key_id`, `aws_secret_access_key` and `aws_session_token`; for GCP `access_token`,
  `private_key`, `private_key_id` and `client_id`. `client_email` and `project_id` are names, not secrets,
  and are not treated as secret pieces;
- a token minted from a service-account key, and the signed JWT assertion sent to mint it;
- for a PEM private key: the key with real line breaks, the key with the line breaks written as `\n` (as inside
  JSON), the key with the line breaks written as `\\n`, and each line of the key body (the base64 lines between
  the `BEGIN` and `END` lines) on its own;
- for each of those, its URL-encoded forms (percent-encoded with `%XX` in either letter case, or a space as `+`)
  and its JSON-escaped form, as before.

Then, in the text being scrubbed:

1. Every whole occurrence of a remembered piece, and every known secret shape, is replaced as before.
2. **Partial echoes.** A run of characters in the text is replaced with `[redacted]` when it is the same as a
   contiguous part of a remembered secret piece and it is long enough to be a real piece of that secret:
   - at least **12 characters**, when the run is made only of letters, digits and the characters
     `+ / = _ - . %` (the characters tokens, keys and their encodings use), or
   - at least **8 characters** and containing at least one digit, when the run starts where a word starts and ends
     where a word ends in the text (so it is a whole word, or several whole words), for example a slice of a secret
     that contains a space.
   The run is made as long as it can be while it still matches a part of a secret piece. A run is not extended into
   characters next to it that are not part of the secret.
3. Runs shorter than these limits are left alone, because short pieces of a secret (for example 4 or 6 characters)
   look like ordinary text, and replacing them would corrupt normal output.

Consequences and limits, stated plainly:

- One line of a private key body, a prefix or suffix of a token, a piece from the middle, and a piece of an encoded
  form are replaced when they meet the length rule above.
- Ordinary words and sentences are kept. A normal word is rarely 12 characters of token characters that also
  appear inside a delivered secret, and a whole word of 8 or more characters with a digit is replaced only when it
  really is part of a delivered secret.
- A piece shorter than 8 characters, or a piece of 8 to 11 characters that is not a whole word with a digit, can
  still appear. That is the chosen trade-off between leaking short fragments and corrupting normal output.
- The scrubbing can only find pieces of secrets Thanos was given. It does not find a secret Thanos never saw.

### Before, on `main` at `d4a3f39`

Run on December 21, 2026 at 8:17 PM MST, with a fake `gcloud` standing in for GCP and a freshly generated test RSA
key (not a real credential) inside a service-account JSON key delivered in `GCP`:

- `pantry-gcp` recorded on GCP with `keymaster:thanos/gcp`. `node thanos/cli.ts check --product pantry-gcp` answered
  `"status": "not-reachable"`, "credential reference keymaster:thanos/gcp was delivered by the factory harness in GCP,
  but its value is not a Google access token (a service account key file is not used, because gcloud and Terraform
  would need it written to a file); the value is not repeated", and exited 1.
- Scrubbing, called directly with the same delivered key and a fake access token remembered: the whole token was
  replaced with `[redacted]`, but a 20-character prefix, a 15-character suffix and a 14-character middle piece of the
  token came through unchanged; one base64 line of the private key body, and a 20-character piece of such a line,
  came through unchanged; the JSON-escaped key had only its `BEGIN` line replaced (as a known secret shape) and the
  body lines after it stayed; and the `private_key_id` field came through unchanged.

### After, on this branch

Code and tests were committed as `42d1f50` at 8:20 PM MST. Run the same way as the "Before" above, on December 21,
2026 between 8:25 PM and 8:26 PM MST, with a fake `gcloud`, a local stand-in for Google's token endpoint on
`127.0.0.1` (named by `BCL_THANOS_GCP_TOKEN_ENDPOINT`), and the same generated test RSA key inside a
service-account JSON key delivered in `GCP`:

- `node thanos/cli.ts check --product pantry-gcp` answered `"status": "reachable"`, "GCP accepts the Keymaster
  credential keymaster:thanos/gcp delivered by the factory harness (a service-account key) for project
  my-project-1", and exited 0, where `main` at `d4a3f39` answered `not-reachable`. Readiness reported Thanos
  **Ready**. The fake `gcloud` saw the minted token in `CLOUDSDK_AUTH_ACCESS_TOKEN`, no
  `GOOGLE_APPLICATION_CREDENTIALS` (one was set on the machine for this run), and `GCE_METADATA_HOST=127.0.0.1:9`.
  `plan` reported the credential reachable the same way.
- With the fake `gcloud` refusing the credential and echoing a private key body line, a 20-character piece of that
  line, the minted token, a prefix of the minted token and the JSON-escaped private key, `check` answered
  `not-reachable` and every echo was `[redacted]`.
- A key without `private_key`: `not-reachable`, "its value is not a usable Google service-account key (private_key
  is missing); the value is not repeated".
- The token endpoint answering HTTP 400: `not-reachable`, "GCP did not give an access token for the service-account
  key in the Keymaster credential keymaster:thanos/gcp delivered by the factory harness: the token endpoint
  answered HTTP 400"; readiness reported **Not reachable**.
- Not delivered, with `GOOGLE_APPLICATION_CREDENTIALS` set on the machine: `not-reachable`, "did not deliver",
  and `gcloud` was not run.
- A delivered raw access token still works as before, but a fake token the cloud refused was reported
  `not-reachable` as before.
- No text file in the state directory held the private key.

The Thanos tests add 13 cases in `thanos/test/gcp-service-account.test.ts` (6) and
`thanos/test/partial-redaction.test.ts` (7). On `main` at `d4a3f39`, with these two test files copied in, 10 of the
13 fail and 3 pass: the existing access-token forms, normal non-secret output kept, and short pieces left alone,
which behave the same on `main`. On `42d1f50` all 13 pass.

The suites, run one after another after `npm ci`, as user id 1000, on `42d1f50` between 8:20 PM and 8:25 PM MST:
Thanos 44 of 44, installer 150 of 150, fleet 73 of 73, QA 30 of 30, portal 748 of 748, and the installer, portal
and QA typechecks passed.

Limits:

- Not run against real Google or inside a real factory run.
- Partial echoes shorter than the limits in item 3 can still appear.
- A 12-character run of token characters that happens to be part of a delivered secret is redacted even when it is
  not an echo, for example a commit SHA that shares 12 characters with a delivered `private_key_id`. This is
  unlikely with random values.
- The minted token is kept in memory for the rest of one Thanos command and minted again by the next command.

### Review of PR #176: \`plan\` gave Terraform the machine's Google credentials (December 21, 2026)

The independent review of this branch at \`74cfcb0\` found one blocking defect. In \`plan\`, the environment given to
Terraform (\`init\`, \`validate\` and \`plan\`) was built from the plain environment of the machine,
\`{ ...process.env, TF_IN_AUTOMATION: '1' }\`. It did not get the resolved Keymaster credential, and it kept the
machine's own \`GOOGLE_APPLICATION_CREDENTIALS\`, \`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE\` and metadata server
settings. So for a GCP \`keymaster:\` reference, \`plan\` could run Terraform with the machine's Google credentials
instead of the delivered one, or with none of the delivered one. This affected both service-account keys and raw
access tokens, and for raw access tokens it was worse than \`main\`: on \`main\`, \`plan\` added the delivered token to
Terraform's environment when the credential was reachable.

Intent for the fix:

- In \`plan\`, Terraform's environment for a GCP environment is built the same way as in \`apply\`: from
  \`credentialChildEnv\` of the credential resolved with \`resolveCredentialAsync\`, plus \`TF_IN_AUTOMATION=1\`. For a
  GCP \`keymaster:\` reference this gives Terraform the delivered access token, or the token minted from the
  delivered service-account key, and removes the machine's Google credentials as in item 2.
- This is done whether or not the credential is reachable. When a \`keymaster:\` credential was not delivered, is
  unusable, or no token could be minted, Terraform \`init\` and \`validate\` still run locally, but without any
  machine Google credential and with the metadata server pointed nowhere. For the other GCP reference forms
  (\`gcp-default\`, \`gcp-account:\`, \`env:\`), Terraform's environment is the machine's environment as before.

Cleanups from the same review, and the intent for each:

1. **More machine key variables.** Item 2 also removes \`GOOGLE_CREDENTIALS\`, \`GOOGLE_CLOUD_KEYFILE_JSON\` and
   \`GCLOUD_KEYFILE_JSON\`, which the Google Terraform provider and client libraries can read as a key or a key file,
   from the child environment of a GCP \`keymaster:\` reference.
2. **RSA only.** A service-account \`private_key\` must be an RSA key. After the PEM check, Thanos reads the key, and
   if it is not an RSA key (for example an EC or Ed25519 key), or cannot be read as a private key, the credential is
   **not reachable**, "its value is not a usable Google service-account key (private_key is not an RSA private
   key)", without repeating it, and no token request is sent.
3. **Scrubbing stays fast on long output.** On \`74cfcb0\`, scrubbing 100 KB of the repeated text \`a1.\` took about
   17 seconds, because the whole-word step looked ahead from every word even when nothing matched. Scrubbing must
   stay fast on long output: 100 KB of repeated \`a1.\` well under 100 ms. The redaction contract in item 3 does not
   change. The whole-word step stops looking ahead from a word as soon as the text from that word is no longer part
   of any remembered secret piece, because a longer run starting there cannot be either.

### Review fix, after

The docs for the fix were committed first (`d5799e7`, 8:49 PM MST), then the code and tests (`d132eca`, 8:52 PM MST).

Checked on December 21, 2026 at about 8:52 PM MST with the new tests, and by timing `scrub` directly:

- `plan` for a GCP `keymaster:` reference, with the machine environment holding `GOOGLE_APPLICATION_CREDENTIALS`,
  `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`, `GOOGLE_CREDENTIALS`, `GOOGLE_CLOUD_KEYFILE_JSON`,
  `GCLOUD_KEYFILE_JSON` and `GCE_METADATA_HOST=metadata.google.internal`: a fake `terraform` recorded its
  environment on every call. With a delivered service-account key, Terraform `init`, `validate` and `plan` got the
  minted token in `GOOGLE_OAUTH_ACCESS_TOKEN`. With a delivered raw access token, they got that token. When the
  credential was not delivered, `init` and `validate` ran with no token. In all three cases every Terraform call
  saw none of those machine variables and `GCE_METADATA_HOST=127.0.0.1:9`. On `74cfcb0`, all three new `plan`
  tests fail.
- A service-account key whose `private_key` is an EC (P-256) key or an Ed25519 key: `check` answered
  `not-reachable`, "private_key is not an RSA private key", sent no token request and did not run `gcloud`.
- Scrubbing 100 KB of repeated `a1.` took about 36 to 38 ms on the fixed code, where the new timing test measured
  about 21 seconds on `74cfcb0`. 100 KB of repeated `ab`, `a1 `, `word1.word2.`, `abc-def_1.` and `x9-` each took
  under 35 ms.

The Thanos tests add 4 cases (3 in `thanos/test/plan-terraform-env.test.ts`, 1 timing case in
`thanos/test/partial-redaction.test.ts`), and the malformed-key case in `thanos/test/gcp-service-account.test.ts`
adds the EC and Ed25519 keys. Of these 17 tests in the three files, 5 fail on `74cfcb0` and all pass on `d132eca`.

The suites, run one after another after `npm ci`, as user id 1000, on `d132eca` between 8:53 PM and 8:58 PM MST:
Thanos 48 of 48, installer 150 of 150, fleet 73 of 73, QA 30 of 30, portal 748 of 748, and the installer, portal
and QA typechecks passed.
