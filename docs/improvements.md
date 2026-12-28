# BCL Fleet improvement tracker

BCL Fleet only. Checked against the code on `main` (`df11ccf`) on 28 December 2026. "Done" means built and on `main`; the fleet work has not been deployed.

**What belongs here:** anything fixed in `BeerCanLabs/bcl-fleet`: the agents' rules and skills, the portal, the installer, Thanos, QA and the fleet's CI.
**What does not:** anything fixed in `BeerCanLabs/agent-factory`. That repository tracks its own work. If fleet work finds a factory problem, it goes there and is only mentioned here as a dependency.

| Area | Found | Done | Partly | Not done | Kept by choice |
|---|---|---|---|---|---|
| Security | 32 | 21 | 8 | 2 | 1 |
| Resilience | 19 | 13 | 6 | 0 | 0 |
| Performance | 11 | 4 | 6 | 1 | 0 |
| Cost | 9 | 0 | 5 | 4 | 0 |
| **Total** | **71** | **38** | **25** | **7** | **1** |

## Security

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| S1 | Review, tally, merge and QA checks are real tools agents call | Done | Takes effect once fleet definition 0.2.0 is installed and a reviewer login is set |
| S2 | Review verdicts cannot be forged by quoted text | Done |  |
| S3 | Archie's intent-map code is reviewed before use | Kept by choice | The owner's decision: always use the latest |
| S4 | Story sign-offs come from signed-in approvals, not typed names | Done | No shipped agent skill calls this check yet |
| S5 | Agents cannot set aside approval, review or QA rules | Not done | Those rule files are still marked agent-owned |
| S6 | AWS product CI never runs PR code beside deploy credentials | Done | Existing jobs change only after rerunning `thanos cicd --create` |
| S7 | Untrusted text is marked as data for every agent | Partly done | Only Archie's messages carry the warning |
| S8 | The agent that writes code cannot also merge it | Partly done | An unprotected repo is reported, not refused; Flo still has admin rights |
| S9 | Local deploys do not expose Thanos's secrets | Partly done | npm install scripts still run |
| S10 | Tessa's browser stays on allowed addresses | Done |  |
| S11 | Similar product names cannot share stacks or identities | Done | Existing environments keep their old names |
| S12 | Deployed products are encrypted and recoverable | Partly done | No HTTPS on AWS; backups and deletion protection are opt-in |
| S13 | Terraform state stays out of images and is locked | Done | Old local state moves at the next deploy |
| S14 | Thanos's credentials and build tools are locked down | Partly done | AWS still uses access keys, not an assumed role |
| S15 | One request cannot freeze the portal | Done |  |
| S16 | Every private portal route needs sign-in and membership | Done |  |
| S17 | Approvals cover exactly the content approved | Done | Items sent without content are tied to a version only |
| S18 | Portal sessions expire and can be revoked | Done |  |
| S19 | People removed from a team lose access | Done |  |
| S20 | Strangers cannot block sign-in | Done |  |
| S21 | Browser security headers and cross-site checks | Done |  |
| S22 | Request and storage limits | Not done | Sign-in blocks anonymous floods, but there are no limits for signed-in users |
| S23 | Registering a product checks the person's right to its repo | Partly done | Checked only in some cases |
| S24 | The dev server is reachable only from its own computer | Done | With typed login only |
| S25 | Invalid maps are refused | Done |  |
| S26 | Combining reviews never loses a blocker | Done |  |
| S27 | Unsafe links are refused in maps | Done | Fixed in our copy; a newer upstream version could lack it (see S3) |
| S28 | CI scans for problems | Partly done | Has secret and dependency scans; no code, infrastructure or image scan |
| S29 | CI installs exact dependency versions | Done |  |
| S30 | Base images are pinned | Partly done | The sample product and the CI image are not |
| S31 | The portal image contains only listed folders | Done |  |
| S32 | PR builds from outsiders need approval | Done | Fork test still to do |

## Resilience

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| R1 | A crash cannot corrupt portal data | Done |  |
| R2 | A leftover lock cannot freeze the portal | Partly done | A brief pause of about 0.2 s remains |
| R3 | One "go" starts one run, even if the reply is lost | Done | Certain only once the factory accepts a start key (handed to the factory session) |
| R4 | A slow factory does not stall the portal | Done |  |
| R5 | Stuck or lost runs are noticed | Done | Alerts only reach a log; needs a service token |
| R6 | Sign-in refresh happens once, not in parallel | Done |  |
| R7 | Errors are logged and shutdown is clean | Partly done | The Docker health check is still wasteful |
| R8 | Simultaneous saves cannot collide | Done |  |
| R9 | The review tools accept normal findings | Done |  |
| R10 | Flo may start Tessa and Thanos | Done | Existing fleets must run install or upgrade |
| R11 | Fix-and-review loops always end | Partly done | QA failures and review errors have no hard limit |
| R12 | Failed deploys leave accurate records | Done |  |
| R13 | Upgrades notice changed content | Partly done | No rollback |
| R14 | Failed onboarding can be repeated safely | Done |  |
| R15 | CI runs every test as a normal user | Done | Live since the CodeBuild update |
| R16 | Timing test no longer flaky | Done |  |
| R17 | All of Thanos is type-checked | Done |  |
| R18 | Network calls have time limits and retries | Partly done | Time limits done; two clients do not retry |
| R19 | Small map drawing bugs | Partly done | One of three fixed |

## Performance

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| P1 | Viewing a page does not rewrite stored data | Partly done | One rare case still writes |
| P2 | Setup and budget pages ask the factory in parallel | Partly done | No overall time limit or cache |
| P3 | Approvals save quickly | Partly done | Reads still load the whole file |
| P4 | Pages are compressed and cached | Partly done | Data answers are not compressed |
| P5 | Reviewers run at the same time | Partly done | Rev has only a written instruction to do so |
| P6 | PRs take turns on, or get their own, test environment | Partly done | AWS only; previews are off by default |
| P7 | The installer is fast and retries | Done |  |
| P8 | CI runs all suites in parallel | Done | Speedup on the live runner not measured |
| P9 | Long text in maps draws quickly | Done |  |
| P10 | Archie's messages no longer carry the whole skill | Done | Needs the installed skill version set or reported by the factory |
| P11 | Flo runs several stories at once | Not done | Also needs the factory to allow several runs of one agent |

## Cost

| ID | Improvement | Status | What is left, or needed to take effect |
|---|---|---|---|
| C2 | Routine deploys run as a script, not through an agent | Partly done | Scripted, but Thanos is still involved in PR deploys |
| C3 | No reviewers paid for when CI is red or only nits remain | Partly done | CI rule is only an instruction; nit-only votes still run |
| C4 | Second reviews look only at what changed | Partly done | The tool requires it but does not list the lines |
| C5 | Each agent gets only the rules for its role | Not done |  |
| C6 | Reviewer model prices are shown and checked | Partly done | Outdated threshold removed; nothing shown |
| C7 | Phase and review budgets are enforced | Not done | Settings only; cost records are not kept on disk |
| C8 | Review cost estimates are right | Partly done | Improved; Tessa and caching are missing |
| C9 | Cody self-checks the work before opening a PR | Not done |  |
| C10 | Fleet budget is split by expected use | Not done | Still an even split |

## Waiting on the factory

| Fleet item | Factory change it needs |
|---|---|
| R3 | Accept a start key when waking an agent, so a repeated request starts one run |
| P11 | Allow several runs of the same agent at once |
| P10 | Report which version of a skill is installed (a setting works until then) |
| Thanos, Tessa and Cody's real work | A way to run with the tools they need; the shared runtime has only Node and Python |
| Agents signing in to the portal | Built (AS6); needs proving on a live factory |
