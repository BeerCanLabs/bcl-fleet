# Install the fleet

Not for product teams.

There is one install path: [install-path.md](install-path.md) defines it in full. Point the command at the
existing factory and sign in as an admin. That is the whole command:

```sh
node fleet/cli.ts https://factory.example
```

No module-path setup. No extra flags. The command works the same on a factory in AWS or in GCP: it uses only
the factory's HTTP API.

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

Re-running the command is safe. An optional local `fleet.json` may set the company slug, and `portalImage`, the
Product Portal image pinned by digest, which the install runs on the factory at `<factory>/fleet` (see
[install-path.md](install-path.md), "The install puts the Portal at /fleet").

`factory fleet install`, `upgrade` and `status` run the same install (see [`installer/README.md`](../../installer/README.md)).

To move to a new version: run `factory fleet upgrade`, approve and adopt the new skill versions in the factory, and only then deploy the new Product Portal. A portal that is newer than the skills starts nobody and names the skill that is too old.
The separate Tessa install path is retired.

GitHub App creation, secrets, and the Product Portal stay in the [IT setup notes](README.md).
