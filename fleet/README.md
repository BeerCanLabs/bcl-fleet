# Fleet install

The one install path for the fleet on an existing factory ([docs/it/install-path.md](../docs/it/install-path.md)).
Point at the factory, sign in as an admin, and the six fleet agents are installed with their fixed display names,
their routes (`github`, `models`) and their skills. The command asks no question: models, the fleet budget and GitHub
Apps are set up in guided setup in the Product Portal. There is no module-path setup and no extra flags.

```sh
node fleet/cli.ts https://factory.example
```

| Display name | Agent id |
|---|---|
| Flow (Fleet Scrum Master) | `<company>-flow` |
| Archie (Fleet Architect) | `<company>-archie` |
| Cody (Fleet Software Engineer) | `<company>-cody` |
| Rev (Fleet Code Reviewer) | `<company>-rev` |
| Tessa (Fleet QA Engineer) | `<company>-tessa` |
| Thanos (Fleet CloudOps) | `<company>-thanos` |

Chuck Finley is factory house staff for budget governance, not a fleet agent. The install does not register
Finley. It checks that the house staff agent `finley` is registered in the factory and reports whether he is
available; if he is not, it says what is missing.

Each agent's skills are registered in the factory's skill catalog (each `skills/<id>` folder is a factory skill
package) and then adopted; a skill version the factory has not approved yet is an open step. Each agent gets its own
GitHub App, planned by the install; creating the apps is a setup step. On a terminal with no session, the command
signs in through the browser, registering its client with the factory first (#181). Re-running the command is safe. `factory fleet install`, `upgrade` and `status` run the same install.

Agent ids and the juror id come from the adopting company's slug (`<company>-cody`, `<company>-juror`).
Nothing the install prints names a publisher.
