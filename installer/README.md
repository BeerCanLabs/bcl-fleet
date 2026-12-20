# Fleet installer

Installs the SDLC fleet onto an **existing** Agent Factory through the factory API. It needs the factory URL and an admin sign-in. It needs no cloud credentials and no Terraform.

This is the `fleet` command for the factory command-line tool (`factory fleet install | upgrade | status`). The factory CLI loads it as a command module (`run(argv, io, ctx)`). It can also run on its own:

```bash
node installer/src/cli.ts fleet install --url https://factory.example
```

## Commands

```
factory fleet install  --url <factory> [--answers <file>] [--auth pkce|device] [--plan-only] [--yes] [--json]
factory fleet upgrade  [--url <factory>] [--to <version>] [--plan-only] [--yes] [--json]
factory fleet status   [--url <factory>] [--verify] [--yes] [--json]
```

`--plan-only` prints the plan and writes nothing. `--yes` applies without a terminal prompt. `--answers` supplies the choices for a script.

## What a run does

1. Takes the factory URL (https, or http on loopback).
2. Discovers how the factory authenticates from `/.well-known` and the login page.
3. Signs in with a browser (PKCE / factory login loopback) or a device code. The session stays in a local 0600 file. The installer never asks for a GitHub token, a cloud credential or a model key.
4. Checks that the signed-in person may admit agents (`agents.create` and the other privileges a plan needs).
5. Asks which agents, target repos, GitHub App installs, models from the factory catalog, and chat surfaces to use.
6. Prints a plan: agents to create or update, secret **references** (Keymaster names, never values), and approvals needed. Nothing is written until the plan is confirmed.
7. Applies the plan through the factory REST API only.
8. Parks when a human approval is still open (GitHub App setup, Keymaster paste, skill adoption). Re-running is safe: completed steps plan as no change.
9. Verifies the result: each agent wakes, Flow can reach Rev and Cody, and a smoke-test pull request completes review.

## Versioned fleet definitions

Each release publishes `installer/artifacts/fleet-definition-<version>.json` (schema `installer/schemas/fleet-definition.schema.json`). The definition lists roles, skills, GitHub permissions, secret reference names, chat surfaces and compatibility. It names no model id and holds no secret.

```bash
node installer/src/definition-cli.ts --version 0.1.0 --out installer/artifacts/fleet-definition-0.1.0.json
```

## Factory CLI wiring

Configure the module by absolute path:

```bash
factory config set module fleet=/absolute/path/to/bcl-fleet/installer/src/cli.ts
factory fleet install --url https://factory.example
```

When the factory CLI already has a session, it passes `ctx.request` and the installer reuses that session.

## Secrets

- GitHub App private keys and chat tokens are stored in the factory Keymaster. The plan and the install record hold names and presence only.
- Answers files, plans, logs and `--json` output are refused if they contain a secret-shaped value.
- See [`process/secrets-rule.md`](../process/secrets-rule.md) and [`access/secrets.md`](../access/secrets.md).

## Tessa install path

Installs Tessa onto a factory through the factory API. This slice verifies the path against a local
factory double. It does not deploy to a live factory.

```
npm install
npm test
npm run typecheck
node src/tessa-cli.ts tessa install --url http://127.0.0.1:PORT --token double-session
```

The installer:

- admits Tessa, adopts `qa`, `qa-browser` and `qa-load`, and leaves `qa.model_tier` unset
- stores secret **reference names** only
- refuses a non-loopback factory URL unless `--allow-live` is passed
- is idempotent: a second install updates the same agent

Open decisions stay unset: where QA sits relative to review, whether a QA failure counts toward the
send-back limit, and which model Tessa runs on.
