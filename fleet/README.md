# Fleet install

Install the fleet on an existing factory with one command. Point at the factory, sign in as an admin, and the seven agents register with their fixed display names. There is no module-path setup and no extra flags.

```sh
node fleet/cli.ts https://factory.example
```

The command discovers how the factory authenticates, signs in as admin, and registers:

| Display name |
|---|
| Flow (Fleet Scrum Master) |
| Archie (Fleet Architect) |
| Cody (Fleet Software Engineer) |
| Rev (Fleet Code Reviewer) |
| Tessa (Fleet QA Engineer) |
| Thanos (Fleet CloudOps) |
| Finley (Fleet FinOps) |

Finley is the FinOps name. An old `fleet.finops.name` setting is accepted and ignored, with one deprecation warning.

The GA intent ([docs/ga.md](../docs/ga.md)) is that the fleet installs Flow, Archie, Cody, Rev, Tessa and Thanos, and that Chuck Finley is factory house staff for budget governance, not a fleet agent the fleet installs. Setup confirms he is available. This installer still registers Finley today.

On an existing deployment the same command sets those display names. A role already bound to an existing agent is left alone. Bindings may sit in an optional local `fleet.json`; the command still takes only the factory URL.

Agent ids and the juror id come from the adopting company's slug (`<company>-coder`, `<company>-juror`). Nothing the install prints names a publisher.
