# The one fleet install path

This page defines the single install path that puts the BCL Fleet on a BCL Agent Factory. It is the intent the
installer code is built to match, under the GA intent in [ga.md](ga.md): one install path, the six fleet agents
running with access to LLMs, each with its own GitHub App, and Chuck Finley confirmed as available from the
factory house staff.

## The one command

```sh
node fleet/cli.ts <factory-url>
```

The command takes only the factory URL. It needs no module-path setup and no extra flags. The factory URL is
`https`, or `http` to a loopback address for a local factory.

It works the same way whether the factory runs in AWS or in GCP. It uses only the factory's HTTP API, discovered
from the factory URL. It never calls a cloud provider, never needs cloud credentials, and assumes nothing about
where the factory runs. (Installing the factory itself on GCP is tracked separately.)

Sign-in: the command discovers how the factory authenticates. It uses a session already held
(`FACTORY_TOKEN` or `FACTORY_OPERATOR_TOKEN`), or signs in interactively as a factory admin. The signed-in
person must be allowed to admit agents. If not, the command says so and writes nothing.

### Other commands are part of the same path

- `factory fleet install`, `factory fleet upgrade` and `factory fleet status` (the factory CLI command module
  in `installer/`, also runnable as `node installer/src/cli.ts fleet ...`) run the same install logic. They
  install the same six agents, with the same ids, names, models, GitHub Apps and Finley check. They add the plan,
  confirmation, upgrade and status features. They are not a second installer.
- The separate Tessa install path (`node installer/src/tessa-cli.ts tessa install`) is retired. Tessa is
  installed by the one command. Running the retired path prints that and changes nothing.

## What the install does

1. **Company slug.** Agent ids start with the adopting company's slug: the `company` in an optional local
   `fleet.json`, else the company the factory reports for the signed-in person, else the first label of the
   factory host. Nothing uses a publisher name.
2. **Registers the six fleet agents**, and only these six:

   | Agent | Display name | Agent id |
   |---|---|---|
   | Flow | Flow (Fleet Scrum Master) | `<company>-flow` |
   | Archie | Archie (Fleet Architect) | `<company>-archie` |
   | Cody | Cody (Fleet Software Engineer) | `<company>-cody` |
   | Rev | Rev (Fleet Code Reviewer) | `<company>-rev` |
   | Tessa | Tessa (Fleet QA Engineer) | `<company>-tessa` |
   | Thanos | Thanos (Fleet CloudOps) | `<company>-thanos` |

   Archie, Tessa and Thanos are always installed. They are not optional.
   The juror helper `<company>-juror` is registered for Rev. It is not a fleet agent.
3. **Gives each of the six a model from the factory model catalog** (`GET /api/v1/models`):
   - An agent that already runs an approved catalog model keeps it.
   - Otherwise the agent gets the factory default model, when that default is offered and approved.
   - Otherwise it gets the first approved model the catalog offers.
   - When the catalog offers no approved model, or the model cannot be set, the install says which agent has no
     model and why, and the install does not report success.
4. **Sets up each agent's skills**: Flow `board-ops` and `epic-map`; Archie `intent-map`; Cody `board-ops`;
   Rev `review` and `tally`; Tessa `qa`, `qa-browser` and `qa-load`; Thanos `aws-deploy`.
   Adopting a skill may need a factory approval; the install reports that as an open step.

   **Archie gets the intent map skill.** GA step 4 ([ga.md](../ga.md)) says Archie turns a PRD into an intent map
   using the intent map skill, so the install gives Archie `intent-map` 3.0.0, the version recorded in
   `BeerCanLabs/intent-map`, at the latest `main` the run resolves (see "Intent Map as a core skill, and how it
   updates automatically" below; the copy vendored in `skills/intent-map` is `1525ddb`). An intent map is an
   epic map (`epic-map-v3`) for one epic, or an initiative map (`initiative-map-v1`) with one epic map per epic.
   For Archie, the intent map skill replaces the fleet's `epic-map` skill: `epic-map` only checks and renders one
   epic map, while `intent-map` is the skill that breaks a PRD down and writes either kind of map. Flow keeps
   `epic-map`, which it uses to enforce the epic map gate.

   The install asks the factory to adopt each skill by id and version (`POST /api/v1/agents/<id>/skills`). It does
   not upload skill packages. The factory can only adopt a skill that is registered in its skill catalog, so
   `intent-map` must be registered there as a factory skill package before the adoption can succeed. When the
   factory refuses the adoption because the skill is not registered, has not passed its checks, or is private to
   another owner, the install reports that skill step as open, with the factory's reason, and carries on. See
   "Archie's intent map skill package" below.
5. **Plans each agent's GitHub App** (see below) and reports which apps, installations and Keymaster
   references are still missing. Creating an app and storing its key are human steps.
6. **Confirms Chuck Finley is available** from the factory house staff (see below).
7. **Reports** each of the six agents with its model, the GitHub App steps still open, any earlier Finley fleet
   agent, and the Finley availability result.

**Re-running is safe.** A second run creates nothing that exists, keeps models that are already right, and
reports the same state.

### Earlier installs

- The earlier one-command install registered agents as `<company>-conductor`, `<company>-architect`,
  `<company>-coder`, `<company>-pr-reviewer`, `<company>-qa` and `<company>-ops-leader`. The one install
  leaves those agents alone and lists any it finds, so an admin can decide what to do with them.
- It never deletes an agent.
- An earlier `factory fleet install` could leave out Archie, and its separate Tessa path installed Tessa on her own. The one
  install adds any of the six that are missing, with the same ids (`<company>-flow`, `-archie`, `-cody`, `-rev`,
  `-tessa`, `-thanos`).
- The agents of an earlier one-command install keep running under their old ids, with their old display names and no
  model set by this install. Nothing moves their GitHub Apps, skills or history to the new ids. An admin decides
  whether to retire them.

## Chuck Finley: factory house staff, not a fleet agent

Chuck Finley handles budget governance as factory house staff. The fleet does not install him.

- **The install does not register Finley.** It does not create `<company>-finops` or any other Finley agent.
- **Earlier Finley fleet agent.** If an earlier install registered `<company>-finops` ("Finley (Fleet FinOps)"),
  the install leaves it in place, does not rename it, and reports it as an earlier fleet FinOps agent that is not
  the house staff Chuck Finley.
- **Availability check.** The factory lists its agents at `GET /api/v1/registry/agents` (privilege
  `agents.read`). A house-staff agent is marked `houseStaff: true` in that list. The factory's house staff
  Chuck Finley has the agent id `finley`.
  The install reports one of these results:
  - **available**: `finley` is in the list, is marked house staff, and is not in the `ERROR` state, retired,
    `PAUSED` or `ISOLATED`.
  - **not available**: `finley` is not registered. The report says a factory admin admits Chuck Finley with the
    factory's one-action Chuck Finley admission.
  - **not available**: `finley` is registered but is not marked as house staff.
  - **not available**: `finley` is in the `ERROR` state.
  - **not available**: `finley` is retired (state `RETIRED_PENDING_PURGE` or `PURGED`, or marked retired). A retired agent
    stays in the list until it is purged. The report says a factory admin admits him again.
  - **not available**: `finley` is `PAUSED` or `ISOLATED`.
  - **unknown**: the list could not be read (for example, the signed-in person may not read agents). The report
    says so.

  Chuck Finley does not need a model of his own for his budget jobs, so a missing model does not make him unavailable.

  An unavailable or unknown Finley is reported. It does not undo the agent install. The install exits non-zero,
  because setup is not complete until Chuck Finley is confirmed available.

## GitHub App for each fleet agent

Each of the six fleet agents has its own GitHub App, with the minimum permissions for its job. An instance may add
permissions, never remove these. Secret references are names only (`github-app-<agent>-id` and
`github-app-<agent>-private-key`), stored in the factory Keymaster.

| Agent | Minimum permissions | Why |
|---|---|---|
| Flow | metadata read, contents write, pull requests write, issues write, checks read, statuses read | Moves work, updates issues and the board, merges when the gate passes |
| Archie | metadata read, contents read, issues write | Reads the repo, writes epic and story issues |
| Cody | metadata read, contents write, pull requests write, issues read | Pushes code and opens pull requests |
| Rev | metadata read, contents read, pull requests write, checks read, statuses read | Reviews and approves; never writes code |
| Tessa | metadata read, contents read, pull requests write, issues read, checks read, statuses read | Posts QA results; never merges or deploys |
| Thanos | metadata read, contents read, pull requests read, issues write, checks read, statuses read, statuses write, actions read | Reads the merged code he deploys and the pull request it came from; reads check runs, commit statuses and workflow runs to watch deploys; writes a commit status to record a deploy result; opens and updates issues when he diagnoses a problem and files a ticket |

Thanos's app cannot push code, approve, merge or change workflows: it has no contents write, no pull requests
write, no workflows write and no administration. His cloud credentials are separate from his GitHub App and are
tracked separately.

The installer plans Thanos's app like the other five. The Product Portal's per-repo green check includes Thanos
with the other fleet agents, and shows whether his app is installed with these permissions on each product repo.

## Installing on a factory in GCP or in AWS (#107)

GA means the fleet installs on a BCL Agent Factory that runs in either AWS or GCP ([ga.md](../ga.md)).
This section says how a factory on GCP differs from one on AWS, and what the one install path does about it.

### What differs between the two clouds, and what does not

Read in `BeerCanLabs/agent-factory` at `50cf1694` (December 20, 2026):

| Concern | Factory on AWS | Factory on GCP | Source |
|---|---|---|---|
| Where secrets are stored | AWS Secrets Manager, names under a prefix | GCP Secret Manager, names under a prefix | `docs/adopting/aws-gcp-mapping.md`, "Data, secrets and identity" |
| How the factory reaches its secret store | `FACTORY_SECRETS_AWS_PREFIX` turns on the AWS Secrets Manager provider | `FACTORY_SECRETS_GCP_PROJECT` turns on the GCP Secret Manager provider (`FACTORY_SECRETS_GCP_PREFIX` is its prefix) | `packages/secrets-bind/src/index.ts`, `providersFromEnv` |
| Secret names in the store | The logical name as it is | A GCP secret id allows only letters, digits, `_` and `-`, so each `/` in a logical name becomes `---` | `packages/secrets-bind/src/index.ts`, `toGcpSecretId` |
| How an operator or tool handles a secret | Through **Keymaster**, the factory credentials API, by name. A value can be written and is never read back. | The same Keymaster API and the same names | `packages/control-plane/src/credentials.ts`; [access/secrets.md](../../access/secrets.md) |
| Names of an agent's GitHub App secrets | `GITHUB_APP_<AGENT_ID>_ID`, `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY` (and `_SLUG`, `_WEBHOOK_SECRET`), with the agent id upper-cased and every character that is not a letter or digit replaced by `_` | The same names | `packages/control-plane/src/github-app-names.ts`, `githubAppSecretNames` |
| Hosting | ECS Fargate services; agents are Fargate tasks | Cloud Run services; agents are Cloud Run Jobs | `docs/adopting/aws-gcp-mapping.md`, "Compute" |
| Front door | ALB, TLS from ACM | Global external Application Load Balancer, TLS from Certificate Manager | `docs/adopting/aws-gcp-mapping.md`, "Front door" |
| Telling which cloud the factory runs on | `GET /api/v1/models/cloud-providers` lists AWS Bedrock and Google Vertex AI; the cloud the factory runs on is first and marked `native: true`. Needs `models.manage` (held by an admin). | The same route | `packages/executive/src/cloud-models.ts`, `detectCloudProviders`; `packages/control-plane/src/route-registry.ts` |
| Local install record of the factory installer | `~/.config/beercanlabs-factory/deployments/<id>.json` records `cloud: aws` and the `api.` host name | The same file records `cloud: gcp` and the `api.` host name | `docs/adopting/aws-gcp-mapping.md`, opening paragraph |

The factory's HTTP API (sign-in discovery, registry, agents, models, skills, Keymaster) is the same code on both
clouds. `GET /api/v1/health` returns only `status` and `privateHealthPort`, so it does not say which cloud.

### What the one install path does

- **Same command on both clouds.** `node fleet/cli.ts <factory-url>` works the same on a factory in GCP and on one
  in AWS. It uses only the factory's HTTP API, never calls a cloud provider and never needs cloud credentials.
- **Cloud detection.** After sign-in, the install finds out which cloud the factory runs on, in this order:
  1. The cloud given by the operator: `--cloud gcp` or `--cloud aws` on `factory fleet install`, `upgrade` and
     `status`. The one command takes only the factory URL, so it has no such option.
  2. `GET /api/v1/models/cloud-providers`: the provider marked `native: true` names the cloud.
  3. A local factory installer deployment record under `~/.config/beercanlabs-factory/deployments/` whose `api.`
     host name is the factory host. Only the `cloud` field and the host names are read.
  4. Otherwise the cloud is reported as **unknown**. The install still runs, because nothing it does depends on
     the cloud.

  The cloud the operator gives comes before the local deployment record: when the factory does not say which cloud
  it runs on, `--cloud` is used even if a local deployment record names another cloud, and the install notes the
  difference. When the operator gives a cloud and the factory reports a different one, the install says so and uses
  the cloud the factory reports.
- **Secrets by reference, never by value.** The fleet agents' credentials are referenced by their Keymaster names.
  The install never reads, writes or prints a secret value, and never calls AWS Secrets Manager or GCP Secret
  Manager itself. On a factory in GCP the report says the references are kept in GCP Secret Manager behind
  Keymaster; on AWS, in AWS Secrets Manager behind Keymaster.
- **GitHub App credential references.** The factory keeps an agent's GitHub App id and private key under
  `GITHUB_APP_<AGENT_ID>_ID` and `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY`. The install checks those names for each
  fleet agent's own id (for example `GITHUB_APP_ACME_FLOW_ID` for `acme-flow`), and also accepts the fleet
  definition's names `github-app-<agent>-id` and `github-app-<agent>-private-key`. The plan and the report show
  the fleet name, the factory name it maps to, and whether the reference is present.
- **Presence.** `GET /api/v1/keymaster/agents/<id>/credentials` answers
  `{ agentId, summary, credentials: [...] }`, and each entry has a `status` (`present`, `missing`,
  `needs_consent`, `missing_scopes` or `needs_reconsent`). A reference counts as present only when its status is
  `present`. A factory that lists only present names counts each listed name as present.
  The factory lists only the credentials an agent declares, and an agent's GitHub App secrets
  (`GITHUB_APP_<AGENT_ID>_ID`, `_PRIVATE_KEY`, `_SLUG`) are stored by the factory's GitHub App setup without being
  declared, so on a real factory they do not appear in that list. The install therefore also counts an agent's
  GitHub App id and private key references as present when
  `GET /api/v1/keymaster/agents/<id>/github-app/installations` answers `configured: true`, which the factory does
  when the agent's app slug is stored (the slug is stored together with the app id and private key).
- **GitHub App state.** `GET /api/v1/keymaster/agents/<id>/github-app/installations` answers
  `{ agentId, configured, owners: [{ org, installed, repositories, permissions }] }`. The app counts as created
  when `configured` is true, and the installed repos are the repos listed under each owner. The older answer
  shape `{ repositories, permissions }` is still read.
- **Report.** The install, and `factory fleet status`, report the factory cloud, how it was found, and the secret
  store behind Keymaster.

### Thanos's skill and GCP

The install gives Thanos the skill `aws-deploy`, whose contract is "Deploy a merged head SHA to an AWS target"
(`skills/aws-deploy/skill.yaml`). That skill assumes AWS. On a factory in GCP the install still sets it up, and
the report says that `aws-deploy` is an AWS skill and that Thanos's cloud-neutral provisioning and deploy are the
`thanos/` commands, which support GCP ([thanos-environments.md](../thanos-environments.md)). A cloud-neutral
Thanos skill is not part of this change.

### What is not verified

No install has run on a deployed factory in GCP or in AWS. The GCP test factory recorded on the build machine
(`gcp-test`, `api.gcp.dalesackrider.com`) did not answer on December 20, 2026: the TLS handshake failed and the
project listed no Cloud Run services. The GCP path is tested against a local factory fake that answers like a
factory whose secrets are in GCP Secret Manager.

### Archie's intent map skill package

`skills/intent-map` holds the whole intent map skill from `BeerCanLabs/intent-map` at `1525ddb` (the latest `main`
when it was synced on December 20, 2026), unchanged:
`SKILL.md`, `references/`, `cli/`, `core/`, `render/`, `schemas/`, `tests/`, `examples/` and the repo's other files.
`SKILL.md` and its references tell the agent to validate, derive, convert and render maps with `python3 cli/map.py`.

The fleet's other skills are described by the fleet's own `skill.yaml` contract (`skills/SKILL_SPEC.md`), and the
map skills are packed by `scripts/pack-skill.mjs`. A factory does not load that format. A factory skill package is a
`.tar.gz` with a factory `skill.yaml` (`spec: 1`, a Python `entry` that defines `tools()`, and a `smoke` block; see
the factory's `docs/SKILLS.md`). The intent map repo has no factory manifest.

The factory package for `intent-map` 3.0.0 is built by:

```sh
node scripts/pack-intent-map.mjs [outDir=dist/packages]   # -> dist/packages/intent-map-3.0.0.tar.gz
```

The package holds the skill's `SKILL.md`, `references/`, `cli/`, `core/`, `render/`, `schemas/`, `tests/`
and `examples/`, unchanged, at the package root, plus two files the fleet adds beside them:
`factory/intent-map/skill.yaml` (the factory manifest) and `factory/intent-map/intent_map.py` (the Python entry).
`--skill-dir` packs another copy of the skill, such as the latest `main` downloaded at install time, and `--commit`
records that copy's commit in the manifest comment. The entry defines five tools:

- `intent_map_instructions` returns `SKILL.md`, or one reference file when `reference` is given, so Archie can read
  the skill inside the factory.
- `intent_map_validate`, `intent_map_derive`, `intent_map_convert` and `intent_map_render` run the skill's own
  `core/` and `render/` code on a map passed as JSON and return the result. They need no shell and write no files.

A person with the `skills.register` privilege registers the package on the factory, for example with
`factory skill register dist/packages/intent-map-3.0.0.tar.gz`. The install does not register skills.

**The factory's skill check refuses the package.** The factory checks a registered package offline and refuses
one that hard-codes an outside web address. The check skips documentation, tests, examples and a top-level
`vendor/` folder. The unchanged skill hard-codes four such addresses: `$schema: https://json-schema.org/...` in
`schemas/epic-map-v3.schema.json`, `schemas/initiative-map-v1.schema.json` and `schemas/map-theme-v1.schema.json`,
and the SVG namespace `http://www.w3.org/2000/svg` in `render/svg.py`. With the skill's files at the package root,
the check refuses the package for those four lines (checked December 20, 2026 with the check script from the
factory repository, `landing-zones/aws/codebuild.tf`, `skill_check.py`, at factory `origin/main` `ed9591f`).

An earlier commit on this branch moved the unchanged skill under `vendor/intent-map/`, and the check then passed.
That is not a fix. The factory's `docs/SKILLS.md` ("Directory Layout & Vendoring") defines `vendor/` as the place
for pure-Python third-party packages the skill depends on, and the check puts `vendor/` on `sys.path` for that
reason. The intent map skill is the skill itself, not a dependency of it, so putting it under `vendor/` only hides
it from the network check. The package therefore keeps the skill's files at the package root, and the check's
refusal stands as an open gap: `intent-map` cannot pass the factory's skill check while the unchanged skill names
those addresses. Changing the skill is not allowed, and changing the factory's check is a factory platform change
that this repo does not make. No file of the skill is changed.

Passing the check does not by itself make `intent-map` adoptable: the package still has to be registered, pass the
factory's checks on that factory, and be approved by a factory admin. Until then Archie still receives the intent
map skill's `SKILL.md` with each PRD from the Product Portal ([archie-intent-map.md](../archie-intent-map.md)).

### Intent Map as a core skill, and how it updates automatically

Dale said on December 20, 2026, at about 1:02 PM MST: "the fleet ships with Intent Map as a core skill for the
planning work with Archie" and "it should auto update to the latest intent map". At 12:58 PM MST he said to use
the latest version of the intent-map skill moving forward.

**Core skill.** The fleet ships the whole intent map skill, unchanged, in `skills/intent-map`. It is the skill
Archie plans with: the Product Portal sends its `SKILL.md` to Archie with each PRD, the install gives Archie
`intent-map`, and the factory package is built from it.

**How auto-update works.** The fleet gets the newest intent map without a person copying files:

1. **Sync into the repo.** `node scripts/sync-intent-map.mjs` reads the latest commit on `main` of
   `BeerCanLabs/intent-map`, replaces `skills/intent-map` with that commit's whole tree, unchanged, and records
   the full commit and time in `skills/intent-map/SOURCE.md`. It also updates the commit and skill version
   recorded in the installer's definition and `factory/intent-map/skill.yaml`. The published fleet definition
   names only the skill id and version, which do not change between intent-map commits.
   `--check` only reports whether the vendored copy is the latest. The sync never changes a file of the skill.
2. **Resolve at install time.** The one command, `factory fleet install`, `factory fleet upgrade` and
   `factory fleet status` each look up the latest commit on `main` of `BeerCanLabs/intent-map` from GitHub.
   - When it is the vendored commit, the vendored copy is used.
   - When it is newer, the run downloads that commit's archive from GitHub, checks that the archive is that
     commit, and uses it. The downloaded copy is kept in the fleet's local state folder, and the factory package
     for `intent-map` is built from it next to that copy. The repo's own files are not changed by an install.
   - The Product Portal sends Archie the `SKILL.md` of the copy resolved this way, so Archie plans with the latest
     intent map even when the repo's vendored copy is older.
3. **When it runs.** On every install, upgrade and status run, and every time the Product Portal starts an Archie
   run for a PRD (a lookup is reused for a few minutes). Nothing updates in the background between those runs, and
   nothing on a schedule. The sync into the repo runs when someone runs it; the fleet's CI has no schedule.
   Resolving a newer intent map downloads it to the machine that runs the command or the portal, and the portal
   sends its `SKILL.md` to Archie. It does not put that commit on the factory as an adopted skill (see
   "Registering the package on the factory" below).
4. **When the latest version can't be fetched.** When GitHub cannot be reached, refuses, or returns something that
   is not the commit it named, the run uses the newest copy it already has: the copy an earlier run downloaded as
   the latest `main`, when the vendored copy is still the one that was vendored when that copy was downloaded;
   otherwise the vendored copy. A vendored copy
   synced after the download is preferred, because the downloaded copy is then older. The run carries on and reports that the
   latest intent map could not be checked, with the reason. `BCL_INTENT_MAP_UPDATE=off` turns the lookup off and
   uses the vendored copy. `BCL_INTENT_MAP_SOURCE=<folder>` points at a local clone of `BeerCanLabs/intent-map`
   instead of GitHub.
5. **How the version in use is reported.** Install, upgrade and status print one line, for example
   `Intent Map skill (Archie): intent-map 3.0.0 from BeerCanLabs/intent-map main at 1525ddb (latest on main,
   downloaded at install; the repo vendors 14bf61e)`, or say that the latest could not be checked and which copy is
   used. `--json` includes it as `intentMap`. The Product Portal records the intent-map commit on each Archie run.
   `node scripts/sync-intent-map.mjs --check` reports the vendored commit and the latest on `main`.

**Registering the package on the factory.** Checked in the factory repository (`BeerCanLabs` agent factory,
`origin/main` at `ed9591f`, December 20, 2026): a skill package is registered with `POST /api/v1/registry/skills`
(`application/gzip`). Registration needs `skills.register`, which admins hold, and which a person who owns an agent
or has the `skills.register` group role also holds. A registered version is `pending` until the factory's skill
checks pass, and only a factory admin can approve it (`skills.decide`). A version number can be registered only
once; versions are immutable. The intent map skill keeps its own version `3.0.0` across commits, so a newer commit
cannot be registered as `intent-map` 3.0.0 once 3.0.0 is registered. The install therefore does not register the
package: registering it would still wait for the factory's checks and an admin's approval, and it would fix
`intent-map` 3.0.0 to one commit. The install resolves the latest intent map, builds its package, and reports the
commit in use. Getting a newer commit onto a factory as an adoptable skill version needs a new version number or a
factory change, and the factory platform is not changed by this repo.

### An earlier install

An install records the definition it used. A later run of the one command, or `factory fleet upgrade`, uses the
definition this copy of the fleet ships, not the recorded one, unless `--definition` names a file. So a factory
where an earlier install gave Archie `epic-map` moves Archie to `intent-map` 3.0.0 when the one command is run
again from this version. When Archie already exists, the run also updates Archie's soul to the definition's soul,
which says he turns a PRD into an intent map with the intent map skill. The install never removes a skill from an
agent, so an `epic-map` adoption left from the earlier install stays on Archie until someone removes it.

`factory fleet install`, `upgrade` and `status`, run on their own as `node installer/src/cli.ts fleet ...`, use a
token in `FACTORY_TOKEN` or `FACTORY_OPERATOR_TOKEN` like the one command. Without one they use a saved session, or
sign in interactively.
