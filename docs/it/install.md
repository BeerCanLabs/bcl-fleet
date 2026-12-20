# Install the fleet

Not for product teams.

Point the installer at the existing factory and sign in as an admin. That is the whole command:

```sh
node fleet/cli.ts https://factory.example
```

No module-path setup. No extra flags. The installer discovers how the factory authenticates, checks that the signed-in admin may admit agents, and registers the seven fleet agents with their fixed display names:

| Display name |
|---|
| Flow (Fleet Scrum Master) |
| Archie (Fleet Architect) |
| Cody (Fleet Software Engineer) |
| Rev (Fleet Code Reviewer) |
| Tessa (Fleet QA Engineer) |
| Thanos (Fleet CloudOps) |
| Finley (Fleet FinOps) |

Finley is FinOps. You do not name that role. An old per-agent FinOps name setting is ignored, with one deprecation warning.

The GA intent ([ga.md](../ga.md)) is that the fleet installs Flow, Archie, Cody, Rev, Tessa and Thanos, and that Chuck Finley is factory house staff for budget governance, not a fleet agent the fleet installs. Setup confirms he is available. This installer still registers Finley today.

If the factory already has the fleet, the same command sets the display names. A role bound to an agent that already exists is left alone. Bindings live in an optional local `fleet.json` (`existing_agents`); the command itself still takes only the factory URL.

GitHub Apps, secrets, and the Product Portal stay in the [IT setup notes](README.md).
