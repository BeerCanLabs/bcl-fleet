# BCL Fleet improvement tracker

BCL Fleet only. Checked against the code on `main` (`c8e3a1dc`) on 28 December 2026. "Done" means built, tested and on `main`. Nothing here is proven on a live site yet: the tests use stand-ins for the factory, GitHub and the clouds.

**What belongs here:** anything fixed in `BeerCanLabs/bcl-fleet`: the agents' rules and skills, the portal, the installer, Thanos, QA and the fleet's CI.
**What does not:** anything fixed in `BeerCanLabs/agent-factory`. That repository tracks its own work. If fleet work finds a factory problem, it goes there and is only mentioned here as a dependency.

| Area | Found | Done | Partly | Not done | Kept by choice |
|---|---|---|---|---|---|
| Security | 32 | 29 | 1 | 0 | 2 |
| Resilience | 19 | 19 | 0 | 0 | 0 |
| Performance | 11 | 10 | 1 | 0 | 0 |
| Cost | 9 | 8 | 1 | 0 | 0 |
| **Total** | **71** | **66** | **3** | **0** | **2** |

## Security

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| S1 | Review, tally, merge and QA checks are real tools agents call | Done | Takes effect once the current fleet definition is installed and a reviewer login is set |
| S2 | Review verdicts cannot be forged by quoted text | Done |  |
| S3 | Archie's intent-map code is reviewed before use | Kept by choice | The owner's decision: always use the latest |
| S4 | Story sign-offs come from signed-in approvals, not typed names | Done | Flo needs the current skills |
| S5 | Agents cannot set aside approval, review or QA rules | Kept by choice | The owner's decision: agents may set aside only rules agents wrote. The approval and QA contract rules are among those. The review, epic and merge gates are owner rules, and Flo's merge tool refuses an agent's change to an owner rule until a person approves it |
| S6 | AWS product CI never runs PR code beside deploy credentials | Done | Existing jobs change only after rerunning `thanos cicd --create` |
| S7 | Untrusted text is marked as data for every agent | Done | Outside the review tools it is an instruction, not a block. Existing fleets must upgrade |
| S8 | The agent that writes code cannot also merge it | Partly done | By the owner's choice an unprotected repo gives a warning only, so protect the repos. No agent app has Administration: a repo and its branch rules are made with a person's GitHub sign-in |
| S9 | Local deploys do not expose Thanos's secrets | Done | On Linux. Elsewhere install scripts are skipped, but the product itself still runs with the person's files in reach, with a warning |
| S10 | Tessa's browser stays on allowed addresses | Done |  |
| S11 | Similar product names cannot share stacks or identities | Done | Existing environments keep their old names |
| S12 | Deployed products are encrypted and recoverable | Done | Opt-in by the owner's choice: turn on data protection, and give a domain on AWS |
| S13 | Terraform state stays out of images and is locked | Done | Old local state moves at the next deploy |
| S14 | Thanos's credentials and build tools are locked down | Done | A person creates the cloud role once. Stored lasting keys still work where someone sets them |
| S15 | One request cannot freeze the portal | Done |  |
| S16 | Every private portal route needs sign-in and membership | Done |  |
| S17 | Approvals cover exactly the content approved | Done | Items sent without content are tied to a version only |
| S18 | Portal sessions expire and can be revoked | Done |  |
| S19 | People removed from a team lose access | Done |  |
| S20 | Strangers cannot block sign-in | Done |  |
| S21 | Browser security headers and cross-site checks | Done |  |
| S22 | Request and storage limits | Done | No limit on the total stored; a restart resets the counts |
| S23 | Registering a product checks the person's right to its repo | Done | On a factory only; products registered earlier are not checked again |
| S24 | The dev server is reachable only from its own computer | Done | With typed login only |
| S25 | Invalid maps are refused | Done |  |
| S26 | Combining reviews never loses a blocker | Done |  |
| S27 | Unsafe links are refused in maps | Done | A local fix that every update puts back, or the update stops |
| S28 | CI scans for problems | Done | Covers this repo, not the products' repos |
| S29 | CI installs exact dependency versions | Done |  |
| S30 | Base images are pinned | Done | The CI stack needs an update to use an exact image. The placeholder image shown before a first deploy is not pinned |
| S31 | The portal image contains only listed folders | Done |  |
| S32 | PR builds from outsiders need approval | Done | Fork test still to do |

## Resilience

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| R1 | A crash cannot corrupt portal data | Done |  |
| R2 | A leftover lock cannot freeze the portal | Done | A save that waits longer than 3 s is refused |
| R3 | One "go" starts one run, even if the reply is lost | Done | Certain only once the factory accepts a start key (handed to the factory session) |
| R4 | A slow factory does not stall the portal | Done |  |
| R5 | Stuck or lost runs are noticed | Done | Alerts only reach a log. A portal on a factory judges runs by their age only |
| R6 | Sign-in refresh happens once, not in parallel | Done |  |
| R7 | Errors are logged and shutdown is clean | Done |  |
| R8 | Simultaneous saves cannot collide | Done |  |
| R9 | The review tools accept normal findings | Done |  |
| R10 | Flo may start Tessa and Thanos | Done | Existing fleets must run install or upgrade |
| R11 | Fix-and-review loops always end | Done | Stops after 5 failed attempts; a comment or a go from the team starts it again. The time of the go reaches Flo only in the message of her wake, and the tool cannot check it against the portal. The tool does not know Flo's login, so her record of a go counts from any app but a workflow of the product and whoever writes the code |
| R12 | Failed deploys leave accurate records | Done |  |
| R13 | Upgrades notice changed content | Done | Rollback was dropped by the owner |
| R14 | Failed onboarding can be repeated safely | Done |  |
| R15 | CI runs every test as a normal user | Done | Live since the CodeBuild update |
| R16 | Timing test no longer flaky | Done |  |
| R17 | All of Thanos is type-checked | Done |  |
| R18 | Network calls have time limits and retries | Done | Reads are tried again after a short failure; writes are sent once. Existing fleets must upgrade |
| R19 | Small map drawing bugs | Done | One of the fixes is a local patch, see S27 |

## Performance

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| P1 | Viewing a page does not rewrite stored data | Done | A view still saves once when a run has ended |
| P2 | Setup and budget pages ask the factory in parallel | Done |  |
| P3 | Approvals save quickly | Done | Each save still writes the whole file |
| P4 | Pages are compressed and cached | Done |  |
| P5 | Reviewers run at the same time | Done | Needs enough approved models from different makers |
| P6 | PRs take turns on, or get their own, test environment | Partly done | On AWS and Google Cloud, but off until turned on. Clearing up old previews has no schedule of its own |
| P7 | The installer is fast and retries | Done |  |
| P8 | CI runs all suites in parallel | Done | A CI run takes about 12 to 14 minutes; it was 8 to 10 before the scans and new tests |
| P9 | Long text in maps draws quickly | Done |  |
| P10 | Archie's messages no longer carry the whole skill | Done | Needs the installed skill version set or reported by the factory |
| P11 | Flo runs several stories at once | Done | Two at once by default. Needs a factory with teams, otherwise stories run one after another |

## Cost

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| C2 | Routine deploys run as a script, not through an agent | Done | Existing products need their CI/CD job created again, with the wake settings. Without those a failed deploy starts nobody |
| C3 | No reviewers paid for when CI is red or only nits remain | Done |  |
| C4 | Second reviews look only at what changed | Done | Reviewers still receive the full change, so the saving is limited |
| C5 | Each agent gets only the rules for its role | Done | Delivered as clearer rules per role. It is not a cost saving |
| C6 | Reviewer model prices are shown and checked | Done | A warning, not a block; shows the default reviewers only |
| C7 | Phase and review budgets are enforced | Partly done | Costs are kept and caps stop new work, but caps are off until set. On a factory the portal counts only what Flo reports |
| C8 | Review cost estimates are right | Done | Tessa's use and the cached share are assumptions |
| C9 | Cody self-checks the work before opening a PR | Done | A pull request opened without the self-check tool is not held back. Set `test_command` in `sdlc.yaml` for existing products |
| C10 | Fleet budget is split by expected use | Done | Set the fleet budget again on an existing fleet |

## Found while doing this work, still open

| Item | What is left |
|---|---|
| Jira as a backlog tool | The agents' Jira apps need write rights like those on GitHub Issues: Rev for epic reports, Cody for story notes |
| Waking Flo on GitHub events | Flo is not yet woken by labels, reviews or comments |
| Blockers found late in a review | After a failed round the next one reviews everything again, so the reviewers must find such a blocker again. With 45 or more on one commit, some keep only their place and lose their text. When 40 files each have one, every round fails until a new commit |
| A product that moves to another repo | On Google Cloud its existing build trigger keeps building the old repo |
| The package registry in CI | Tests no longer call GitHub, but a slow npm registry can still turn a build red |
| Progress on maps in the portal | Drawing the states waits for the next version of the intent-map skill |
| Cody's note when an approach is rethought | There is no tool for it |
| One team per product | Needs factory changes |
| Code in submodules of submodules | Cody's self-check leaves it out |

## Waiting on the factory

| Fleet item | What it needs |
|---|---|
| R3 | Accept a start key when waking an agent, so a repeated request starts one run. Not proven on a live factory |
| P11 | Teams, so that several runs of one agent can go at once |
| P10 | Report which version of a skill is installed (a setting works until then) |
| C7 | Let a portal on the factory read the recorded costs. Until then it counts what Flo reports, and a cap can be passed unnoticed |
| Cody's workspace | Built; its separation from other work is not proven on Cloud Run |
| Tessa and Thanos's jobs in GitHub | Built for AWS and Google Cloud. A person sets up cloud access once and protects the `ci-jobs-v1` tag before it is made |
| Agents signing in to the portal | Built; needs proving on a live factory |
