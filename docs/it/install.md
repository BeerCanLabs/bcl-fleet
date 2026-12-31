# Install the fleet

Not for product teams.

There is one install path: [install-path.md](install-path.md) defines it in full. It takes an existing factory, a factory
admin, and Node 22.18 or newer, in a copy of this repo. It works the same on a factory in AWS or in GCP: it uses only the
factory's HTTP API.

## 1. Say what to install

Put the answers in a file, and use the same file for the plan and the install:

```json
{"company":"acme","repos":["acme/web"],"chatSurfaces":["slack"]}
```

`company` is the first part of each agent's id. `repos` are the repos the fleet works on, and may be empty. `chatSurfaces` may be
empty, `discord` or `slack`. `reviewerLogin`, a GitHub login, is optional. Without a file the command asks on a terminal, and
answers given there count for that run only.

## 2. Plan, then install

```sh
node installer/src/cli.ts fleet install --url https://factory.example --answers answers.json --plan-only
node installer/src/cli.ts fleet install --url https://factory.example --answers answers.json --portal-image <repository>@sha256:<digest> --yes
```

The first one signs you in, in a browser, and changes nothing. The second one installs. Where an output says `factory fleet`, it
is the same command: `node installer/src/cli.ts fleet`.

It registers the six fleet agents with their fixed display names, gives each a model from the factory model
catalog, sets up their skills, plans each agent's GitHub App, and confirms Chuck Finley is available from the
factory house staff:

| Display name | Agent id |
|---|---|
| Flo (Fleet Scrum Master) | `<company>-flow` |
| Archie (Fleet Architect) | `<company>-archie` |
| Cody (Fleet Software Engineer) | `<company>-cody` |
| Rev (Fleet Code Reviewer) | `<company>-rev` |
| Tessa (Fleet QA Engineer) | `<company>-tessa` |
| Thanos (Fleet CloudOps) | `<company>-thanos` |

Chuck Finley is factory house staff for budget governance, not a fleet agent. The install does not register
Finley. It checks that the house staff agent `finley` is registered and reports whether he is available.

Re-running the command is safe. `--portal-image` is the Product Portal image pinned by digest, which the install runs on the
factory at `<factory>/fleet` (see [install-path.md](install-path.md), "The install puts the Portal at /fleet"). When proxies are in
front of the factory, add `--trusted-proxies <0-8>` with the factory's own `FACTORY_TRUSTED_PROXY_COUNT`. The Portal uses it to
limit new AI sign-ins by address ([portal-sign-in.md](../portal-sign-in.md)), and later upgrades keep it. All commands and
options are in [`installer/README.md`](../../installer/README.md). `node fleet/cli.ts <factory>` is a short form of the install without a file: it takes the
company and the Portal image from a local `fleet.json`.

## 3. Approve what the agents may do

The install approves nothing. A factory admin who may set policy (`policy.set`) and decide on skills approves it:

```sh
node installer/src/cli.ts fleet approve --url https://factory.example
node installer/src/cli.ts fleet approve --url https://factory.example --list <id> --told-by-person "<what you say to it>"
```

The first one writes nothing. It lists, for each agent, every skill with its version, what it may do with it at each system, its
calls to the Portal, and the systems, helpers and other agents its rules allow already. The second one approves exactly that list,
as whoever signed in:

- If anything changed since the list was made, nothing is approved, and the new list is shown.
- Only this fleet's agents and skills are on it, and a skill only when the factory holds the very package this fleet version
  ships. What is not on it, such as a skill the factory still checks, is named with what to do.
- What the factory refuses is shown in its words. A person without the right can approve nothing here either.
- When the factory does not answer, or approves another version that somebody asked for at the same moment, the output says
  which agent to check.
- What a skill does at a system the agent's rules do not let it use is not approved with it. The list says so.
- The words are kept with the approval on the factory, and in `approvals.jsonl` beside the install record on this computer.

Exit code 0: nothing is left to approve. 4: a list waits. 3: part of it was approved, or it is not known. 1: none of it.

Once the Portal runs, a fleet admin finds the same list there, on fleet setup and at `<factory>/fleet/ui/setup/approvals`, and
their AI at `GET /portal-api/fleet-approvals`.

## A new version

Run `node installer/src/cli.ts fleet upgrade --url https://factory.example --yes`. It keeps the answers of the install. Then approve the new
skill versions as above, and only then run the same upgrade with `--portal-image` for the new Portal: a Portal that is newer than
the skills starts nobody, and names the skill that is too old. When the new Portal is there first, approve in it.

The separate Tessa install path is retired.

GitHub App creation, secrets, and the Product Portal stay in the [IT setup notes](README.md).
