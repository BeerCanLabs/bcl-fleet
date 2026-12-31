# Fleet installer

Installs the SDLC fleet onto an **existing** Agent Factory through the factory API. It runs the one install path
([`docs/it/install-path.md`](../docs/it/install-path.md)), the same install as `node fleet/cli.ts <factory-url>`:
the six fleet agents Flo, Archie, Cody, Rev, Tessa and Thanos, each with its routes, its skills (the fleet's skill
packages are registered in the factory's skill catalog first) and its own GitHub App plan, and the check that Chuck
Finley is available from the factory house staff. It chooses no model: guided setup in the Product Portal does. It never registers
Finley as a fleet agent. With `--portal-image <repository>@sha256:<digest>` it runs the Product Portal on the factory
as the add-on service `fleet`, at `<factory>/fleet`; without one it reports building the image as an open step. It needs the factory URL and an admin sign-in. It needs no cloud credentials and no Terraform.

This is the `fleet` command for the factory command-line tool (`factory fleet install | upgrade | approve | status`). The factory CLI loads it as a command module (`run(argv, io, ctx)`). It can also run on its own:

```bash
node installer/src/cli.ts fleet install --url https://factory.example --answers answers.json --plan-only
```

## Commands

```
factory fleet install  --url <factory> [--answers <file>] [--company <slug>] [--portal-image <repo>@sha256:<digest>] [--trusted-proxies <0-8>] [--auth pkce|device] [--reviewer-login <login>] [--plan-only] [--yes] [--json]
factory fleet upgrade  [--url <factory>] [--to <version>] [--portal-image <repo>@sha256:<digest>] [--trusted-proxies <0-8>] [--reviewer-login <login>] [--plan-only] [--yes] [--json]
factory fleet status   [--url <factory>] [--verify] [--yes] [--json]
factory fleet approve  [--url <factory>] [--list <id> --told-by-person "<what the person said>"] [--json]
```

`factory fleet approve` lists what a factory admin still has to approve and writes nothing; with the id of that list and the person's words it approves exactly that list, as the person who signed in ([`docs/it/install.md`](../docs/it/install.md), "Approve what the agents may do").

`factory fleet status` without `--verify` reports each of the six fleet agents' state as the factory's agent list reports it and whether each has an approved model, and wakes no agent. If the agent list cannot be read, or answers in a shape that is not an agent list, each of the six is reported as unknown rather than missing. With `--verify`, the new check does not change the exit code. `--verify` wakes every agent (see [`docs/it/install-path.md`](../docs/it/install-path.md), "Fleet status").

`--plan-only` prints the plan and writes nothing. `--yes` applies without a terminal prompt. `--answers` supplies the choices: use the same file for the plan and the install, because answers typed on a terminal count for that run only.

## What a run does

1. Takes the factory URL (https, or http on loopback).
2. Discovers how the factory authenticates from `/.well-known` and the login page.
3. Uses `FACTORY_TOKEN` (or `FACTORY_OPERATOR_TOKEN`) when set. Otherwise signs in with a browser (PKCE / factory login loopback) or a device code, only on a terminal; a non-interactive run with no session fails promptly and says the factory session is missing ([docs/it/install-path.md](../docs/it/install-path.md), "Sign-in for `factory fleet install`, `upgrade` and `status`"). The session stays in a local 0600 file. The installer never asks for a GitHub token, a cloud credential or a model key.
4. Checks that the signed-in person may admit agents (`agents.create` and the other privileges a plan needs).
5. On a terminal without `--answers`, asks for the company slug, the target repos and the chat surfaces. It asks nothing about models, the budget or GitHub Apps; `node fleet/cli.ts` asks nothing at all.
6. Prints a plan: agents to create or update, secret **references** (Keymaster names, never values), and approvals needed. Nothing is written until the plan is confirmed.
7. Applies the plan through the factory REST API only.
8. Registers each skill version the agents adopt, unless the factory catalog has it, then asks for each adoption.
9. Parks when a setup step is still open (a model to choose in guided setup, GitHub App setup, Keymaster paste, skill versions to approve with `fleet approve`). Re-running is safe: completed steps plan as no change.
10. Verifies the result: each agent wakes, Flo can reach Rev, Cody, Tessa and Thanos, and a smoke-test pull request completes review.

## Versioned fleet definitions

Each release publishes `installer/artifacts/fleet-definition-<version>.json` (schema `installer/schemas/fleet-definition.schema.json`). The definition lists roles, skills, GitHub permissions, secret reference names, chat surfaces and compatibility. It names no model id and holds no secret.

```bash
node installer/src/definition-cli.ts
```

The command writes the artifact for `DEFINITION_VERSION` in `installer/src/definition.ts`. A change to what the
definition says takes a new version: raise `DEFINITION_VERSION`, run the command, and leave earlier artifacts as they
are. `installer/artifacts/content-lock.json` records what the definition and each fleet skill held at each version;
the tests fail, and the command refuses, when content changes under a version already recorded. A skill that changes
takes a new `version` in its `skill.yaml`, which also means a new definition version. An upgrade of an installed fleet
reads the published definition unless the install was given its own with `--definition`. How the commands behave
against a slow or failing factory, and what an upgrade notices, is in
[`docs/it/install-path.md`](../docs/it/install-path.md), "A slow or failing factory".

## Factory CLI wiring

Configure the module by absolute path:

```bash
factory config set module fleet=/absolute/path/to/bcl-fleet/installer/src/cli.ts
factory fleet install --url https://factory.example
```

When the factory CLI already has a session, it passes `ctx.request` and the installer reuses that session.

## Factory cloud (AWS or GCP)

`factory fleet install`, `upgrade` and `status` accept `--cloud aws|gcp`. Without it, the cloud is read from
`GET /api/v1/models/cloud-providers` (the provider marked `native`), else from a local factory installer deployment
record, else reported as unknown. The report names the cloud and the secret store behind Keymaster (GCP Secret
Manager or AWS Secrets Manager). GitHub App credential references are checked by the factory Keymaster names
`GITHUB_APP_<AGENT_ID>_ID` and `GITHUB_APP_<AGENT_ID>_PRIVATE_KEY`, and presence is read from the Keymaster
`credentials` list. See [`docs/it/install-path.md`](../docs/it/install-path.md), "Installing on a factory in GCP or in AWS".

## Secrets

- GitHub App private keys and chat tokens are stored in the factory Keymaster. The plan and the install record hold names and presence only.
- Answers files, plans, logs and `--json` output are refused if they contain a secret-shaped value.
- See [`process/secrets-rule.md`](../process/secrets-rule.md) and [`access/secrets.md`](../access/secrets.md).

## Tessa install path (retired)

The separate Tessa install path is retired. Tessa is one of the six fleet agents installed by the one install
path ([`docs/it/install-path.md`](../docs/it/install-path.md)), with a model from the factory catalog and her
`qa`, `qa-browser` and `qa-load` skills. `node src/tessa-cli.ts tessa install` prints that the path is retired
and the command to use instead, and changes nothing.
