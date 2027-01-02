# What is left

One list says what still has to be done before the fleet works, and one says it for a product. Each step has its state, who
does it, and the exact call, or the link with what to click there. The portal's own pages and a person's AI read the same
list, so they cannot say different things. It is worked out each time it is asked; nothing is ticked off by hand.

- `GET /api/setup/status`: fleet setup, for a fleet admin. The same steps are at the top of guided setup (`/ui/setup`).
- `GET /api/products/<id>/enablement`: a product, for its team. The same steps are on the product's page.

Both answer `{"steps": [...]}`, in the order to do them:

```
{ "id": "connect-github", "title": "Connect GitHub",
  "state": "done | next | later | working | blocked",
  "who": "product team | repo admin | fleet admin | GitHub owner",
  "call": { "method": "POST", "path": "/api/...", "body": {} },
  "link": "https://...", "click": "what to click there",
  "ai": "may | when told | person only",
  "why": "only when blocked: what has to change, and who changes it; or when working: what is going on",
  "waitSeconds": 60 }
```

- **state.** One step is `next`. A step is `later` when an earlier one that it needs is open. It is `working` while Flo, Archie,
  Thanos or the portal is at it: nobody has to do anything, and `waitSeconds` says when to ask again. It is `blocked` when something
  outside the list has to change first, or when the portal can't see how it is; `why` says which. The portal never guesses:
  what it can't see is neither done nor missing. A blocked or working step does not hold up a later one that does not need it.
- **call.** `path` is below the portal's address, so with the portal at `https://factory.example/fleet` the path `/api/x` is
  `https://factory.example/fleet/api/x`. A value such as `<GitHub organization>` is for the caller to fill in. An AI that sends one back as it is gets
  400 `placeholder_left`, and nothing is changed.
- A step that is `done` or `working` has no call, link or click: there is nothing to do.
- **ai.** What a person's own AI may do with it ([portal-sign-in.md](portal-sign-in.md), "Your AI signs in as you").

## Fleet setup

| Step | Done when |
|---|---|
| `install-fleet` | The factory lists all six agents, what they may do is approved, and they can run. |
| `create-github-apps` | Each agent has its GitHub App. A person clicks. |
| `install-github-apps` | Each app is installed on the organization with the permissions it needs. A GitHub owner clicks, and chooses "Only select repositories" with the repos the fleet works on, never "All repositories". GitHub wants at least one repo. |
| `choose-models` | The fleet has a budget and each agent has a model. The call is for the budget first, when an agent waits for one. `blocked` while the factory offers no model to choose. |
| `connect-cloud` | Thanos can use the cloud account of the fleet's test product. See below. |
| `choose-defaults` | The fleet configuration misses nothing: company, GitHub organization, cloud and region. |
| `approve-setup` | A fleet admin approved once that each product gets its own team ([factory-teams.md](factory-teams.md)), and it is not paused. What the portal finishes under that approval by itself does not open the step again. |
| `let-portal-wake-flo` | The portal may wake Flo when work stands still ([flow-handoff.md](flow-handoff.md), "Lost wakes"). Saving a product by someone who may do this sets it too. `blocked` when her webhook is not there yet: `factory fleet upgrade` sets it. |
| `github-sign-in` | The factory lets product teams set up repos with one GitHub sign-in ([github-repo-setup.md](github-repo-setup.md), "Once for the factory"). First the call, then a person at GitHub. The fleet works without it, so it comes late and holds up nothing. Left out where the factory does not offer it. |
| `limit-github-apps` | On the list only while an app may use **all** repositories of the organization. A GitHub owner limits it, with the link to each installation. The fleet works meanwhile, so it is the last step and holds up nothing. When the factory does not say which repos an app may use, the readiness list says that it is not known. |

The GitHub organization is one of the defaults, and the apps are created on it. So on a new fleet `choose-defaults` can be
next before `create-github-apps`.

### Connect the cloud account

`connect-cloud` names one thing at a time: the fleet's test product, its environment (account, region, and where the credential is
kept), what that record still misses, by the field of the call (`allowedFrom`, or `domain` and `hostedZone`), and whether Thanos may
create and deploy. All of them are a fleet admin's calls; whoever runs the cloud account knows the account and the credential.

Flo sets the test product up, with a repo and `sdlc.yaml`. When she did not finish, the step is open with her reason and the
call that starts her again, also when the cloud account is fine. When the repo's name is taken, the call gives it another name. While she is at it, the environment can be recorded already; then the step is
`working` until she is done.

Then the credential counts:

- **`keymaster:` reference.** The factory gives it only to Thanos's own runs, so the portal can't try it, and says so. The step is
  done when Thanos has reported that he created the infrastructure of that environment. It is `working` while he reports that he is
  at it. It is `blocked` when that failed, with his reason, and when no run has reported yet: then a fleet admin asks Thanos to
  create the environment, which costs money in the cloud account. The step's `link` opens "Talk to an agent" on the factory with Thanos
  chosen, and `click` has the sentence to send. There is no call of the portal for it: it is the factory's own
  `POST /api/v1/agents/<company>-thanos/wake` with `{"input":{"message":"..."}}` and the person's own sign-in there, which an AI with only the
  portal's token does not have. A deploy doesn't count, because the product's
  CI/CD job makes those with an identity of its own. After another account or credential is recorded, only a try that began later counts.
  When he could not use the credential and nothing was ever created, send the corrected account, region or credential with the
  same call. When some of it may exist, only the credential can change; for anything else Thanos destroys it first. A try that has not
  ended after two hours counts as interrupted: ask him to create the environment again.
- **Any other reference.** The portal asks the cloud itself where it has the cloud's CLI. Its own image has none, so there it goes by
  Thanos's reports as above, and says that this is why.

### Approve what the agents may do

After an install or an upgrade the agents' new skills, and what they may do with them, wait for a factory admin who may set policy
(`policy.set`) and decide on skills. `install-fleet` is then next, with the call for it:

- `GET /portal-api/fleet-approvals` answers the list: `id`, `fleetVersion`, `catalog` (versions approved in the factory's skill
  catalog first), `agents`, and `waits`. Each agent has `skills` (`id`, `version`, `replaces`, `package`, `permissions`,
  and `notIncluded`: the systems its rules do not let it use, with how many of the skill's actions are left out there),
  `permissions` for the skills it has already, `portal` (its calls to this portal), and what its rules allow now: `systems`,
  `helpers`, `wakes`. A permission is `system`, `method`, `path` and `hold` (a person approves it each time). `waits` says what is
  not on the list and why: `upgrade`, `later`, `look`, or `other` for what is not this fleet's.
- `POST` with `{"list": "<id>"}` approves exactly that list, with the person's own rights on the factory. An AI needs
  `toldByPerson` too. 200: all of it. 207: part of it, or the factory did not answer, or it approved another version that
  somebody asked for at the same moment. `results` has each as `approved`, `refused`, `not tried`, `not known` or
  `other version`; after the last two, check that agent on the factory. 403: the factory lets this person approve none of it.
  409: the list changed, or this portal has not shown it since it started, so nothing was approved; `list` is the one there is now.

A person reads the same list at `/ui/setup/approvals` and presses Approve. Each approval is in `fleet-approvals.jsonl` in the data
folder: the list that was asked for (`asked`), the person, and `results`, which say what became of it. When an AI sent it,
`throughAi` has its name and `told` what it says the person said; else `how` is `pressed` or `sent`. The factory gets the same as the reason. A skill is on the list only when the factory
holds the very package this portal's fleet version ships. Before there is a portal, `fleet approve` does the same
([it/install.md](it/install.md), "Approve what the agents may do").

### Choose the agents' models

`GET /portal-api/fleet-models` shows each agent's model and what the factory offers, with prices where the factory has them.
`POST` with `{"models": {"all": "<name>"}}`, or with a name for `flow`, `archie`, `cody`, `rev`, `tessa` or `thanos`, sets
them with the fleet admin's own rights on the factory. An agent that is not named keeps its model. When the factory refuses
one agent, the answer is 207 and names it. Guided setup asks the same questions.

## A product

| Step | Done when |
|---|---|
| `register-product` | The product is there. |
| `connect-github` | Each repo is connected to the product. |
| `add-agents` | All six agents are on each repo, and Flo finished: with a new product, its repo and `sdlc.yaml` are recorded, whatever her last run was about; with the product's own repos, her first look at them ended well and its `sdlc.yaml` is known ([guided-setup.md](guided-setup.md), "The sdlc.yaml of an existing product"). One she was told to go on before is not opened again for a missing `sdlc.yaml`. It names each repo where an agent is missing. When Flo did not finish, it gives her reason and the call that starts her again, `POST /portal-api/products/<id>/repo` with `{"action":"retry"}`. When all it waits for is her pull request with `sdlc.yaml`, it has the link to that, says when she looks at it next, and the same call makes her look now; while the checks of it run it is `working`. It is also `working` while she runs, and for 15 minutes when the factory did not confirm that she started. `blocked` with the reason when she is stuck or has no budget left. |
| `send-prd` | A PRD, as text or as a file, or a chat reached Archie, or a map is there. It can be sent before the steps above it are done: Archie only draws, and nothing is built before the go. When the newest PRD did not become a map, the step is open again and says so, also when an older map is there. A map that is approved and waits for the go comes first; else an older map that is not approved can still be approved, and the step says that it is from an earlier PRD. A PRD given with a new product is kept until the repo is ready, and goes to Archie while the person who gave it is signed in: the step is then `working`. When sending it failed, it is open and says why. |
| `approve-map` | No map waits for approval, and one is approved. While Archie draws, this is `working`, and also while he answers a message about the map or revises it from comments: nothing has to be sent again. When his work fails, the portal has him do it again by itself, up to two more times, and `why` says "second try". What he brings is read here, and the title and the revision are those of the map as it is then. A map that names a repo of somebody else can't be approved (`409 map_repo_not_yours`); the step then has the call that tells Archie. |
| `have-a-cloud` | The product has a place to deploy to, or Thanos creates it himself while the first story is built. Nothing here is the team's to do. `blocked` when no cloud is connected, which a fleet admin does once for all products, when Thanos could not create it, with his reason, or when somebody had it removed. It holds up no other step. Left out when deploys are off for the product. |
| `tell-flo-to-go` | Flo was told to go on every approved map. That is done once for a map and stays done: work that stops afterwards goes on by itself ([flow-handoff.md](flow-handoff.md#lost-wakes)). A map that is approved later has its own first go. It waits for `connect-github` and `add-agents`. On a product that Flo was told to go on before, a later start of her that came to nothing does not reopen `add-agents` or refuse a go; only while she is setting it up, a go waits. |

While Flo is not on a repo, `connect-github` has her install page as its `link` and says in `click` what to choose there. After a
sign-in that found her missing, `click` begins with "Flo is not on <repo> yet, so nothing was done."
([github-repo-setup.md](github-repo-setup.md#whether-flo-is-on-the-repo)).

For an existing repo, one of its admins first adds Flo by a link, then the person signs in to GitHub once. The portal adds
the other agents from that sign-in, so `connect-github` and `add-agents` are usually done together
([github-repo-setup.md](github-repo-setup.md)). When an agent is missing later, that takes the person's sign-in again. That
is why an open `add-agents` is for a person only. So is merging a pull request where the repo's rules ask for a person: an AI may only send the call to look now.

If Flo's run ended before she reported the repo that the sign-in created, `connect-github` has that same call instead.

In the answers about a product, `repoQuestion` is what Flo still asks about its repo. With `signIn` in it, one GitHub sign-in on that page answers
it; without, it takes a one-time code. `skillsUnread` on a run means that the factory did not say which version of its skills the
agent has. The run goes on, and nobody has to do anything. Only when its answer can't be read does the portal say that old skills may be why.

`POST /api/products/<id>/maps/<map>/approve` with `"start": true` approves the map and tells Flo to go in one call, as the map page's "Approve and start building" does. `start` in the answer says whether she started; when not, the approval stands.

Only the product's team can do these. A fleet admin who is not on the team sees the list too; what would be next is then
`blocked`, and `why` names who is on the team.

Code: `portal/src/setup/steps.ts` judges, `stepsOfFleet` and `stepsOfProduct` in `portal/src/server.ts` read. Tests:
`portal/test/steps.test.ts`, `portal/test/whats-left.test.ts` and `portal/test/github-repo-setup.test.ts`.
