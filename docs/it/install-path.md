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
4. **Sets up each agent's skills**: Flow `board-ops` and `epic-map`; Archie `epic-map`; Cody `board-ops`;
   Rev `review` and `tally`; Tessa `qa`, `qa-browser` and `qa-load`; Thanos `aws-deploy`.
   Adopting a skill may need a factory approval; the install reports that as an open step.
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
