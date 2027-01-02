# Owner approves the map and tells Flo to go

This page specifies the handoff in GA acceptance test step 5 ([ga.md](ga.md)): "The owner approves the map and
tells Flo to go, the same way a human would." It closes the design half of GA gap 12. Tickets:
BeerCanLabs/bcl-fleet#105 and #29.

## Intent

A human owner approves the intent map, and then tells Flo to go as a separate act, the way they would message
Flo. Flo then runs in the factory and uses Cody, Rev, Thanos and Tessa to build and deploy the product.
Handing work to those agents is Flo's job once it is running. The portal's job is to start Flo with enough
context and to show what happened. The portal does not do Flo's work and does not fake it.

## Today

- Map approval locks the map and calls `takeOverApprovedMap` on `LocalFlowRunner`
  (`portal/src/setup/flow-run.ts`), a stand-in inside the portal process that records "Flo has taken over the
  approved epic map." No factory run starts.
- Portal Save calls `LocalFlowRunner.start`, which onboards the product inside the portal process.
- There is no separate "go" step.

## How the factory starts an agent

Checked in `BeerCanLabs/agent-factory` at `6a19d5c` (December 20, 2026). The fleet does not change the factory.

- `POST /api/v1/agents/:id/wake` starts a run of that agent and delivers `input` to it. It needs the
  `agents.wake` privilege on that agent, which the `operator` role holds. It answers `202` with the run record
  (`runId`, `agentId`, `state`), or `200` with an existing run. A run of a busy agent is queued and still
  answers `202`.
- Refusals: `401` not signed in, `403` the caller may not wake this agent, `404` no such agent (Flo is not
  installed), `409` the agent is paused or isolated, `402` budget exceeded, `412` a required secret is not bound.
- `GET /api/v1/runs/:id` reads a run (`runs.read`). Run states are `QUEUED`, `STARTING`, `WORKING`,
  `BLOCKED_BUDGET_EXCEEDED`, `BLOCKED_FOR_HUMAN`, `BLOCKED_UNHEALTHY`, and the end states `DONE`, `FAILED`,
  `TIMED_OUT`, `CANCELLED` and `PRE_FLIGHT_MISSING_SECRET`. A finished run carries `result` or `error`.
  `DONE` with `stopped: "step_limit"` and no reply means the agent used all its steps: the portal takes it as not finished, says so, and it can be started again.
- The fleet installer already wakes agents this way (`installer/src/verify.ts`).
- The fleet's harness contract ([../harness/contract.md](../harness/contract.md)) names `phase-start` as the
  event sent to Flo when "the owner starts a phase". That is the owner's "go".

## What the agent reads

The factory gives an agent created from a configuration only the `message` of a wake's input. Seen on December 30, 2026: Flo was
told to use "only the values in onboarding", got no such values, and stopped without creating the repo.

- The portal writes the data into the message, as one JSON block after the text, for Flo and for Archie
  (`portal/src/setup/wake-message.ts`). Beside the message it sends only `event`, `source`, `startKey` and `keepReply`,
  which the factory and the portal read. Where these docs say that `input` has a field, an agent finds it in that block.
- A message has at most 200,000 characters. An approved map that is too large for it is named without its content, and
  Flo's tool reads it from the portal. Anything else that is too large starts nobody, and the page says so.
- The agent's answer comes back as `reply` in the run's `result`. The portal asks for that with `keepReply: true`, because
  its wakes have no channel to answer on. A factory that does not know `keepReply` keeps no answer: the portal then sees
  that the run ended and not what the agent said.
- **The text is one plain sentence about what happened; the steps are in the agent's skills.** What to do with each `event.type`, and how
  the answer ends, is in [process/portal-wakes.md](../process/portal-wakes.md), which `rules_sheet` gives with `event`, and in the
  onboard-product skill. A factory may check a wake's text as a person's input. On December 30, 2026 a content filter stopped Flo's
  onboarding because the message held her tool calls and answer format, which read like a prompt attack; the plain sentence passed.
  `portal/test/short-messages.test.ts` keeps every message like that.
- **Update the skills before the portal starts anyone.** An agent that has a skill older than
  `NEEDED_SKILLS` in `portal/src/setup/skill-versions.ts` is not started, and the page names the skill and the version. When the
  factory does not say which versions an agent has, the agent is started, and when its answer cannot be read the page names older skills
  as a possible cause. On a go the portal looks at Archie's skills too, because Flo's first step is often to wake him. Order: `factory fleet upgrade`, approve and adopt the
  skills, then the portal; the older portal works with the newer skills.
- Archie uses the intent map skill installed on him; its text is never in a message ([archie-intent-map.md](archie-intent-map.md), section 10).

## Stories of an approved intent map

The map the owner approves on its page is an intent map (`epic-map-v3`), and approval locks that revision. The Ready check
(`POST /api/products/:id/ready`) takes that lock as the map's approval. The
owner decided on December 28, 2026 that this approval is enough for work to start; an intent map needs no
`epic-map:approved` label.


- The map given with the story must have the content of the locked revision. Only its `approval` field, which writes the
  approval down, may differ. The map may also be left out: the portal then reads the locked revision the story names.
  A caller that has a map file sends it, so that a file that has moved on from the approved revision is noticed.
- When the team approved a changed map of the same epic later, that one counts. A story that names the earlier map stays Ready
  when its demo is the same on both; otherwise it is not Ready, and the reason names the demo and what is different
  ([map-progress.md](map-progress.md#when-a-changed-map-is-approved)). The map file may be either of the two meanwhile.
- The map is approved before the epic and its stories have issues, so it does not list them. The epic lists its stories,
  and each story names the map's id in the portal (`map`, for example `epic-3`), the demo it is for (`demo`, the demo's
  `id`) and that demo's slice (`slice`, its `lane_id`).
- Rev's review of the epic is checked as before. Nobody signs the epic or its stories, because the team approved the map.
  The approval is for the epic issue the map names (`epic.number`). When it names none, the lock keeps the first epic that
  was Ready with it (`epicIssue`). Another epic cannot use it
  ([definition-of-ready.md](../process/definition-of-ready.md#stories-of-an-approved-intent-map)).
- A YAML epic map (`epic-map-v1`) approved as a grooming item, and the signatures of its stories, count as before.

`GET /api/products/:id/map-approvals/:map` tells Archie and Flo whether a map is approved: `approved`, and when it is not, the
`reason`. It is approved only when the locked revision is the current one and still says what was approved. The answer also
has `revision`, `contentHash`, `epicNumber` (or null), `approvedBy`, `role` and `approvedAt`, and, only when it is approved, the map itself (`data`). Flo's tool
saves that map in the repo. Archie's tool makes a story only when the map file there says the same.

Code: `portal/src/quality/ready.ts`, `portal/src/dor/intent-map.ts`, `portal/src/maps/approval.ts`. Tests: `portal/test/ready-intent-map.test.ts`.

## From the go to the first story

`flow_ops_next_step` (`skills/flow-ops/flow_next.py`) finds the next step from GitHub and the portal each time, so Flo calls the same tool on the go and
whenever Archie or Rev wakes her about the epic. It remembers nothing itself. The first line that applies is the step:

| What is there | What happens |
|---|---|
| no epic issue | Flo wakes Archie to save it |
| the epic's header is not valid | Flo wakes Archie with the errors |
| the approved map is not in the repo | the tool saves it, and waits up to 15 minutes for the checks of its pull request |
| checks green, Rev has not looked at this commit | Flo wakes Rev |
| Rev approved | the tool merges through the merge gate and shows the map on the epic |
| a check failed, none ran, or they take too long | Flo wakes Thanos or Cody with what the checks say; when they are repaired the tool starts the checks again |
| Rev sent the approved map back | a person decides; it is said once on the pull request and in Flo's answer |
| a demo has no story, or the epic does not list one | Flo wakes Archie, with the demos or stories |
| the epic's current text has no clean review in the portal | Flo wakes Rev; when Rev sent it back, Archie with the findings |
| a story is not Ready | Flo wakes Archie with the errors |
| the product deploys and has no CI/CD job yet | Flo wakes Thanos to make it, beside everything else ([The first deploy](#the-first-deploy)) |
| stories may start | the tool opens the phase issue and takes their places; Flo wakes Cody for each |
| a story is being built | see [From the first story to done](#from-the-first-story-to-done); this is looked at first |

- **Slow checks.** GitHub's check events do not reach Flo on a factory. After 15 minutes the tool answers `again`, and Flo calls it once more in the same
  run. When they still run after that, the agent who can look at them is woken.
- **Asked twice.** Before Flo wakes Rev or Archie the tool writes that on GitHub, with the text or commit it is for (marker `fleet-next-step`).
  Asked again within 58 minutes (Thanos: 30 minutes, Cody: two hours), it answers `wait`, unless the factory says that the agent's run has ended (for Cody: a run that builds or repairs a story). After that the wake counts as lost and is given again, at most three times in a day; then a person is told.
  The first step, the epic, has no issue to write on, so the portal keeps that wake; when Archie is woken twice, his tool finds the epic that is there.
- **An approved map that Rev sends back** cannot be changed in its pull request. The team has a changed map drawn and approves that one, or someone who may
  write to the repo merges the pull request.

Tests: `portal/test/approved-map-chain.test.ts` (a real portal and the real tools of Flo, Archie and Rev, with scripted agents), `skills/flow-ops/tests/test_next.py`.

### From the first story to done

The same tool, `flow_ops_next_step`, takes every story in progress as far as it goes (`skills/flow-ops/flow_story.py`). Each agent does its part with one
call and gets back, word for word, what to wake Flo with (`wake_flow`), because an agent has few steps in a run and a run that ends without that wake leaves
the story standing.

| What is there | What happens |
|---|---|
| Cody's run ended, as he or the factory says, and left no pull request that is ready | he is woken once more with what stopped him; the second time the story gives its place back, and Flo starts it again by herself after 30 minutes, at most three times in a day. After five such runs in all with nothing new between them it stops, on whatever days they were, and the team is told once. A comment of the team on the story starts it again with a fresh count. The same holds for a repair whose two runs left no new commit |
| a pull request that is ready | Flo wakes Rev, whose tool waits up to 20 minutes for its checks |
| a check failed, none runs, Rev sent it back, or its branch is behind | Flo wakes Cody with the findings, within the story's budget of rounds and as often as `max_retry_loops` allows |
| Rev approved and the checks are green | the tool merges through the merge gate |
| merged | Flo wakes Thanos; `thanos_wait_deployed` waits up to 25 minutes for the product's CI/CD job. When the product's infrastructure or job is not there, it makes them first, up to 35 minutes in all |
| the deploy failed, or there is no Dockerfile | the story is opened again, and Cody repairs it in a new pull request; what only a person can repair is said to the team |
| deployed | Flo wakes Tessa; `tessa_test_story` runs the checks and posts the result on the merged pull request |
| the same version is reported again, or late an older one | nobody is woken: the wake of Tessa holds the version she was asked to test, and a newer one or a new deploy is another reason to ask |
| the story is in another repo than the product's main one | its issue says once that only the main repo has a place to deploy and a CI/CD job, and what the team can do; nobody is woken |
| the product is not deployed by the fleet | the story is done with its merge and green checks |
| Tessa's result is a fail | the story is opened again, and Cody repairs it in a new pull request |
| Tessa's result is a pass | the story is done, its issue is closed, and the next ones start |
| the stories of a demo are done | the tool says so in the portal; a demo that a person has to try is told once on the epic, and an agent the team named for it is woken |
| the team says that a demo is not right | its last story starts again, with what they wrote |

A story that is stopped or waits for a person holds up no other one. Nobody presses anything when it is settled: where GitHub shows it, Flo sees it at her next look, and where it
does not, the person says so in a comment on the story or its pull request, or writes to Flo on the map's page. She writes that down there once (`story_goes_on`), and what was asked and counted before is settled. So a story or epic that stopped for its failed attempts starts again with a fresh count. Every wake is written on the issue or pull request first, so asking twice wakes nobody twice.

Tests: `portal/test/approved-map-stories.test.ts`, and those of `tessa_test_story` and `thanos_wait_deployed` in their skills.

### The first deploy

A CI/CD job starts at a push, so a story merged before there is one is not deployed by it. So at the first look after the go, Flo wakes Thanos with `deploy-setup`
when the portal says that the product has no infrastructure or no job (`setup` in `GET /api/agent/products/<id>/environment`). He makes both while the
first story is built ([thanos-environments.md](thanos-environments.md), section 4e), and wakes her.

- Until they are there a pull request that is ready to merge waits (`story_waits_for_cloud`). Building and reviews go on.
- His run is taken as lost after 40 minutes, or when the factory says that it ended. He is woken at most three times in a day, and five times in all.
- What only a person can settle is said once on the epic and on the map's page. Flo asks him again by herself after an hour, then after twice as long each time and once a day at most, five times in all, or as soon as somebody of the team wrote on the epic. When no cloud is connected, he is not woken;
  it goes on at the next look after a fleet admin connected one.
- Code: `skills/flow-ops/flow_cloud.py`.

### Every way it can stop

**Rule.** Flo keeps the work from hanging up. A problem goes to the agent who can solve it, with what is known, and that agent wakes her. A person is
told only what is theirs: one plain sentence that says who does what, on GitHub, in Flo's answer and on the map's page. Nobody is asked to start the work again: **the go is given once, and the system keeps the work going** ([Lost wakes](#lost-wakes)).

| Stop (`step`) | Who can solve it | What Flo does |
|---|---|---|
| no epic, its text is not valid, a demo has no story, a story is not listed or not Ready (`epic_missing`, `epic_text`, `stories_missing`, `stories_not_listed`, `stories_not_ready`) | Archie | wakes him with the errors; stories that are Ready start meanwhile |
| a check of a build or deploy fails (`map_checks_failed`) | Thanos | wakes him with name, conclusion, summary and address of each check |
| any other check fails | Cody | opens an issue for it, once for each pull request, and wakes him with it |
| a check was cancelled or is stale | Flo | starts the checks again, before she wakes anyone |
| no check runs, and the repo has no workflow (`map_without_checks`) | Flo, Rev | adds the test workflow with `add_test_workflow`, in a pull request that Rev reviews and the gate merges; then starts the checks again |
| no check runs, although there are workflows | Cody | wakes him: his workflow has to start on pull requests |
| checks still run after 15 minutes (`map_checks_slow`) | time, then Thanos or Cody | looks again in the same run; then wakes the agent who can look |
| Rev has not looked, his round failed, or his approval is for another commit (`map_review`, `epic_review`) | Rev | wakes him for the commit or text that is there now |
| Rev sent the epic's text back (`epic_sent_back`) | Archie | wakes him with the findings |
| GitHub refuses the merge because the branch is behind | Flo | takes the default branch in, once a day; checks and Rev look at the new commit |
| Rev sent the approved map back (`map_sent_back`) | product team | tells them: a changed map, or a merge by hand. Agents may not change what was approved |
| the map in the repo was changed by someone, or its approval is for another epic (`map_changed_by_someone`, `map_of_another_epic`) | product team | tells them |
| a person closed the epic, or someone a pull request of Flo's (`epic_closed`, `map_pull_closed`) | whoever wants it built | tells them to open it again and then to write to Flo on the map's page; the portal does not start her to look at it |
| Rev's GitHub login is not set, two agents share one app, a draft, no allowed merge method, a rule that refuses the merge (`map_not_merged`) | fleet admin or repo admin, named for each | tells them which setting |
| the epic failed too many rounds, or Rev asks for a decision (`epic_held`, `epic_needs_a_person`) | product team | tells them; the limit is the product's `max_retry_loops` |
| Thanos or Cody says that a person has to act, for example a missing permission or credential | the one the agent names | tells them in the agent's words |
| an agent was woken three times in a day for the same thing, or the checks were started three times (`...-stuck`) | Flo, later | says which agent and what for, and asks it again by herself when the day is over |
| an agent was woken five times in all for the same thing, over any number of days, or the checks were started five times (`...-stopped`) | product team | says it once, and asks that agent again only when somebody of the team answered: a comment there, or a message to Flo on the map's page |
| a person stopped the agent's run in the factory (`...-cancelled`) | whoever stopped it, or the team | starts nobody for it; it goes on when somebody of the team answers |
| a story's run was lost (`story_retry`, `story_lost`) | Cody, once more; then later again | wakes him with what stopped him; then says what it was, and starts the story again after 30 minutes, three times in a day at most. After five such runs in all (`story_lost-stopped`) the story stops until the team answers |
| a story used up its rounds or failed too often (`story_held`, `story_stopped`), or Rev asks for a decision (`story_needs_a_person`) | product team | tells them on the pull request; the other stories go on |
| a merged story cannot be deployed for want of a permission, a credential or quota (`story_deploy`) | the one it names | tells them in Thanos's words, and has the deploy tried again after an hour, then after twice as long each time and once a day at most, five times in all |
| no cloud is connected, the environment was removed, or Thanos could not make the place to deploy (`cloud_missing`, `cloud_removed`, `cloud_needs_a_person`) | a fleet admin, or the one it names | tells them on the epic; stories are built and not merged |
| a merged story is in a repo of the product that is not deployed (`story_repo_not_deployed`) | product team | says on the story's issue what is missing and what they can do |
| a phase issue cannot be read or changed | time | the stories of the other phases start all the same; the next look does the rest |
| a story is `blocked` | a person | says it; the other stories go on |
| every story that may start runs (`stories_running`) | nobody | Cody's end wakes her |
| every story and demo is done (`stories_done`) | nobody | she has closed the phase issues and the epic; a demo that is not right, a new story or a changed map opens them again |
| GitHub or the portal does not answer | time | calls the tool again, up to twice in the run |
| the factory refuses a wake | fleet admin | says which agent; for a story she gives its place back |

While the map is not merged, nothing new of its epic can start: a story is Ready only with the approved map on the default branch. Other epics go on.

**The checks run again** when Flo puts a new commit on her own branch `fleet/epic-map-<epic>-...`; an app may not restart another app's checks. The commit
takes in the default branch and leaves the map file as it is. It is never forced. Rev's approval is for one commit, so he looks at the new one, and the
merge gate decides as always. This happens at most three times in a day for a pull request, and is written down before it is done.

**A repair by Cody** has a pull request of its own. He reports it like any story, and Flo's tool finds it by the issue it closes, also when he did not. When `flow_ops_merge` merges it, its answer has `next`: Flo goes on with the epic that waited.

#### Lost wakes

**Intent.** A person tells Flo to go once. Work that stops is continued by the system, with no person and no button. Only a real cause for a person waits for one, and then the page says for whom and for what. Every start costs money, so nothing that always fails is started without end, and nobody is started only to look whether a person has acted more than once a day.

At the end of each run check (section 7, every 90 seconds) the portal looks at every approved map that counts now and for which a person told Flo to go. When nobody is at work on it, it starts Flo, and her tool finds the step.
It is one mechanism for all of these:

| How a started map can stop | Who picks it up | After how long |
|---|---|---|
| An agent that Flo woke ended (done, failed or out of time) and did not wake her: Archie, Rev, Tessa, Thanos, or Cody on a story | the portal starts Flo, who wakes that agent again | 3 minutes after its run ended, then 6, 12, 24 ... |
| Flo found whom to wake, and her run ended before she did | the portal starts Flo | about 5 minutes after her run ended |
| Flo's run ended, failed or ran out of time without a step | the portal starts Flo | 3 minutes, then 6, 12, 24 ... |
| Flo was started and nothing was heard of her (the run hangs before her tool, or the factory lost it) | the portal starts Flo | 15 minutes; 3 after the factory says that it does not know the run |
| Flo found nobody to wake, and nobody is at work | the portal starts Flo | 3 minutes, then 6, 12, 24 ... |
| The factory could not start her (not reached, overloaded, paused, budget spent), on the go or later | the portal tries again | 5 minutes, then 10, 20, 40, then every hour, for as long as that lasts |
| GitHub does not answer her tool (`github_down`) | the portal starts Flo | 3 minutes, then 6, 12, 24 ..., a day at most |
| The run of an agent is held in the factory for its budget, for a person or because the agent is paused | that run itself, once it may go on | nobody is woken a second time meanwhile, however long it takes |
| The factory did not answer a start | the portal sends the same call again, which starts one run however often it is sent | every check |
| An agent was woken three times in a day for the same thing and did not manage it (`...-stuck`) | Flo asks it again, five times in all | when the day is over |
| Cody's runs for a story came to nothing twice (`story_lost`) | Flo starts the story again | 30 minutes, three times in a day, five runs in all; then a person decides |
| A deploy, or the place to deploy, needed something from a person (`story_not_deployed`, `cloud_needs_a_person`) | Flo has Thanos try again, five times in all. A deploy that succeeded since (the commit status `thanos/deploy/<environment>` on the merged commit or the newest one of the default branch) starts him again too, also after the fifth, three times until the team answers | an hour, then twice as long each time, a day at most; after a deploy at Flo's next look |
| A person has to act (Flo said `tell_team`) | Flo looks whether it is done | once a day; within minutes when somebody writes to her on the map's page |
| A person signed a demo off, or said that it is not right, and Flo was not told | the portal starts Flo | 3 minutes |
| A demo waits for the team to try it | the sign-off, which the portal sees itself | 3 minutes after it; else a look once a day |
| A story stopped after its failed attempts (`max_retry_loops`, 5 at first), or a phase's budget is spent | a person decides: a comment on the pull request, or a higher budget | Flo looks as for any person |
| Nothing says how it stopped, for example because the portal cannot read the factory's runs | the portal starts Flo | an hour without any sign on the map, or `stories.check_after_minutes` while a story is built, when that is longer |
| The epic, or a pull request of Flo's, was closed | a person opens it again and writes to Flo | no start until then |
| A person stopped a run of Flo's, also one that an agent had woken, or of the agent she waits for in the factory | somebody of the team writes to Flo | no start until then |
| For a week nothing came further and nobody of the team did anything | somebody of the team writes to Flo: the map rests | no start until then |

- **Pauses and limits.** Each start without progress makes the next pause twice as long, up to a day. Whatever the reason, the portal starts Flo at most 6 times in an hour for one map, and for one
  map at a check. Progress starts the pauses anew: a step her tool had not found before, a story that starts or changes, a demo's check or sign-off, Rev's review of the epic, or a person who did what they had to. A start, of Flo or of a story, is no progress, and neither is a look of hers that finds what she found before. A call of an agent
  only shows that somebody is there. Access, budgets and the stop after five failed attempts hold as for any run.
- **A map rests** when for 7 days nothing came further and nobody of the team did anything: no go, no sign-off, no answer and no message. The portal then starts nobody for it. That holds for a map that is as old when the portal is upgraded, too.
  The page says since when it rests and how it goes on. Time in which nothing could go on for a reason outside the map does not count: the factory took no start or held a run, or GitHub did not answer.
  That holds until Flo was started 30 times without progress.
- **Write to Flo.** Where a map waits for a person, rests, or a run was stopped, its page has a box to write to her (`POST /api/products/:id/maps/:map/write-to-flo` with `message`, for somebody of the team; an AI sends it only when the person told it to).
  It says that what waited for the team is settled, so it counts like their comment, and the portal starts Flo with it at once, or when her run of that moment has ended. It approves nothing and changes nothing that was approved. On a map on which everything is built it is refused (`map_finished`), because nobody would read it.
- **What happens on GitHub** is not told to the portal: no webhook of GitHub reaches it. So a comment or an issue that is opened again there is found at Flo's next look, a day later at most, and for a closed epic or a map that rests only after a message to her.
- **Five in all.** The count stands on GitHub, in what Flo wrote on the issue or pull request, so it holds over days, restarts and new portals. A new commit or text that an agent looked at starts it anew for the story, and so does an answer of the team. A start does not.
- **When the map itself stands still**, the page says why and who changes it: the product's main repo is not connected, a later approved map took its place, or the map the portal holds is missing or is not the one that was approved.
- **Never** while the portal knows that a run of Flo's for the product is live, while the run of an agent she waits for is seen at work, when all demos are done, when a later map took its place, or when the stored map is not the one that was approved.
- **Which run has ended.** Flo's tool tells the portal with its step everybody it waits for or wakes, for each story. At each run check the portal looks on the factory for the run that Flo's run woke
  (`GET /api/v1/runs?agent=<agent>`, where `actor` names the run that woke it). It counts as ended when neither its helpers nor a run it woke still works; when Flo woke one agent twice in one run, when both have. Her tool then wakes that agent once more without waiting for the hour.
  A wake that Flo may not have sent counts as ended two minutes after the later of her run's end and that agent's last run's end, because it may have joined a run that was already live. As long as a run was seen and did not end, it counts as there, and her tool wakes nobody for the same work again. A lost wake of Cody for the checks of the map waits for his two hours, because Rev still looks at his repair.
- **Which run of Flo's missed a step.** Her tool tells the portal which run found one. A run of hers that ended without, and woke nobody, is the one the portal or a person started last for the map, or one that an agent's run woke. Which map that one was for
  follows from the runs: one of Flo's runs that found a step on this map woke the agent, whose run, or one after it, woke her. A run that a person stopped is no reason to start anybody. The page says that, and who it was where the factory's run names it (`cancelledBy`).
- **With which rights it reads.** With the portal's token (`PORTAL_FACTORY_SERVICE_TOKEN_FILE`), else with the rights of somebody of the team who is signed in (who gave the go, else who looked at the product last, else who opened its demos last).
  When nobody is, it cannot see that another agent's run ended, and the hour holds. So give the portal the token where nobody is signed in all day.
- **One of her runs at a time looks at a map.** Before she looks, her tool asks the portal for the turn at the same address (`step: turn:start`), and waits while another run has it
  ([factory-teams.md](factory-teams.md), "Within one product").
- **What Flo gets** is what a go sends, with `go.again: true`. `go.by` is who told her to go. She calls `flow_ops_next_step`, which finds the step, tells the portal
  (`POST /api/products/:id/map-steps/:map`) and with it what it did itself (`did`) and the issue or pull request it is about (`on`), which the page shows. With older flow-ops the portal knows only what the demos say.
- **Restart and two portals.** Each start is written to `lost-work.json` in the data folder, under a lock, before it is sent. When no answer comes, the same
  call with the same delivery id is sent again, and the factory starts one run for it. A refusal starts nothing, is shown on the map's page with its reason and the time of the next try, and does not count as a start. The factory answers 401 also in a short fault, so only refusals over an hour or more make fleet setup and the page say that it has to be
  set up again. The portal still goes on trying.
- **A slow start.** The factory answers when the run has started, which can take longer than the portal waits. The same call then gets `duplicate: true`, without a run id until there is one.
  That is no answer yet. A call the factory has, but whose run it does not name within the hour, counts as a start, and the next one is a new call.
- **When the portal cannot start her**, because it has no secret yet or its run checks are off, the page says so and names who lets it: a fleet admin, once, in fleet setup. That is the cause to remove, so the page has no button to work around it.

**Who may.** Nobody is signed in then, so the portal calls Flo's webhook on the factory (`POST /api/v1/hooks/<flo>`), signed with a secret of its own
(`FLOW_HOOK_SECRET`). The authority for the work is the approval and the go that are recorded; the call carries no person's rights, and the portal checks
again that both are there. The factory runs her as its webhook, so her own policy and budget hold. The secret can start Flo, for the team of a product of this fleet, and do nothing else. A call that is sent twice starts
one run. A forged one is refused, and an old one that got through would only make her look at an approved map again: her tool reads the map and its approval
from the portal, not from the call. The portal also wakes her this way to look again at her pull request with an existing product's `sdlc.yaml`; the authority for that is
the yes of the repo admin who connected the product ([guided-setup.md](guided-setup.md), "The sdlc.yaml of an existing product").

**Setup.** `factory fleet install` or `upgrade` gives Flo the webhook ([install-path.md](it/install-path.md), "Flo's hook"). The portal makes the secret, stores it on the factory
with the rights of a signed-in person who may, and keeps its copy in `flow-hook.json` in the data folder, readable only by the portal. It does so when such a person saves a product or tells Flo to go,
or presses **Let the portal wake Flo when work stands still** in fleet setup. A secret that the factory no longer accepts is made anew in the same way.
Until it is set up, the work on a map stops when an agent's run is lost. Fleet setup says so in "Lost work is picked up by itself", and so does the map's page; once it is set up, the work goes on by itself.

Code: `portal/src/fleet/lost-work.ts`, `portal/src/fleet/awaited-runs.ts`, `portal/src/fleet/missed-runs.ts`, `portal/src/setup/flow-hook.ts`. Tests: `portal/test/lost-work.test.ts`, `portal/test/missed-runs.test.ts`, `portal/test/flow-hook-setup.test.ts`, `portal/test/approved-map-chain.test.ts`, and `portal/test/paid-runs.test.ts`, which lets fourteen days pass for each way a map can stand still and counts the runs.

## Design

### 1. Approval locks the map and waits for the go

`POST /api/products/:id/maps/:mapId/approve` keeps its checks (signed in, team member, decision authority,
current revision) and locks the approved revision. It does **not** start Flo. The lock records Flo as
waiting: state `queued`, progress "The map is approved and locked. Tell Flo to go to start Flo."

### 2. The owner's go

After the lock, the Flo panel at the top of the map page says that the map is approved, by whom and when, so nobody looks for an
approval button. It shows a **Tell Flo to go** button to a team member whose role holds decision
authority under the product's approval rule (the same people who may approve the map). Pressing it is the
owner's go, a structured action with no free text to interpret.

The map page's **Approve and start building** does the approval and this go in one press, and so does the
approval call with `"start": true`. The approval stands when the go is refused.

`POST /api/products/:id/maps/:mapId/go` (the button's form posts here). Only `POST` is the go. Any other
method, such as a `GET` from a pasted or linked address, starts nothing and answers `405`.

- `401` when not signed in; `404` when the caller is not on the product team; `403` when the caller's role
  does not hold decision authority; `409` when the map is not locked (not approved yet), and
  `409 product_not_set_up` while Flo has not finished setting a brand-new product up: her run on the map would hide that. The same holds for a product with its own repos while no `sdlc.yaml` is known for it: she would stop at the first story. The answer says why, and the
  map's page then has no button. A product whose map she started on before, or whose stories are under way, is not held up by an `sdlc.yaml` that only the record misses.
- **The go is given once for an approved revision.** From then on the page has no button for that map, whatever happens, and shows what is going on instead. A go that is sent again
  starts nothing and returns the recorded run with `alreadyStarted: true`. A revision that is approved later gets its own first go.
- A go counts when the factory started Flo, or could not at that moment for a reason that passes (it cannot be reached, is overloaded, she is paused or her budget is spent: then it answers
  `202` and the portal starts her as soon as it can). It does not count when the factory refused the person (`401`, `403`), does not know Flo, or misses a secret of hers: the page says why and keeps the button.
- After the go the panel shows, in the button's place, who works on what since when, what Flo did last and what comes next; for whom it waits, for what, with the link; or why Flo's last run came
  to nothing and when the portal starts her again. Opening or reading the page never starts a run.
- Two goes for the same locked map that arrive together (a double click, or two tabs) start Flo once. The
  second waits for the first and then returns the run the first recorded.
- Otherwise it asks the factory to start Flo (section 3) and records the result on the lock and on the
  product (`flowRun`), so the product shows Flo's run id, progress and result.

### 3. Starting Flo in the factory

When a factory is configured (`PORTAL_FACTORY_URL`), the default Flo runner is the factory runner, for both
Save and go. The local stand-in is used only when no factory is configured (development and tests), and a
deployed portal with a factory never falls back to it.

The factory runner calls `POST /api/v1/agents/<flow>/wake` on the factory API.

- **Which Flo.** `PORTAL_FLOW_AGENT_ID` when set; otherwise `<company>-flow`, where `<company>` is
  `PORTAL_FLEET_COMPANY`, else the company slug from the factory host, the same rule the installer uses
  ([it/install-path.md](it/install-path.md)). The installer can also take the company slug from a local
  `fleet.json` or from the company the factory reports, so when the installed slug is not the host's first
  label (for example `factory-dashboard.dalesackrider.com`), the deployment sets `PORTAL_FLOW_AGENT_ID` or
  `PORTAL_FLEET_COMPANY`. A wrong id is reported plainly as "Flo (`<flow>`) is not installed on the factory."

**Find the installed agent (intent, December 20, 2026).** The portal should start the Flo that the fleet install actually registered, without anyone having to set `PORTAL_FLOW_AGENT_ID` or `PORTAL_FLEET_COMPANY`. So when neither is set, before it wakes Flo, the portal reads the factory's agent list (`GET /api/v1/registry/agents`) with the signed-in person's own factory authorization. Reading the list wakes no agent. It picks Flo like this:

- If `<company>-flow` guessed from the factory host is on the list, the portal uses it, as before.
- Otherwise, if exactly one agent on the list has an id ending in `-flow`, the portal uses that agent. This is the case when the install used a company slug that is not the host's first label, for example from `--company`, a local `fleet.json` or the company the factory reports.
- Otherwise, if more than one agent on the list has an id ending in `-flow`, the portal wakes none of them and records plainly that it cannot tell which Flo the fleet installed, naming the candidates and saying to set `PORTAL_FLOW_AGENT_ID`.
- If the list cannot be read, is not an agent list, or has no agent ending in `-flow`, the portal uses the id guessed from the host, as before, and the wake reports a missing Flo plainly.

An explicit `PORTAL_FLOW_AGENT_ID` or `PORTAL_FLEET_COMPANY` is always used as set, and the list is not read.

**Retired agents are not candidates (intent, December 20, 2026, independent review of #130).** The factory keeps a retired agent on its agent list (`GET /api/v1/registry/agents`) with state `RETIRED_PENDING_PURGE` and `retiredAt` set until it is purged. A retired agent cannot be the Flo the fleet installed, so the portal leaves out every agent the list reports as retired (`retiredAt` set, or state `RETIRED_PENDING_PURGE` or `PURGED`) before it picks. A retired `<company>-flow` guessed from the host does not count as listed. A retired agent ending in `-flow` is not a candidate, so it neither makes the choice ambiguous nor gets woken as the only one.


**On `main` since [PR #130](https://github.com/BeerCanLabs/bcl-fleet/pull/130).** The lookup is in `portal/src/setup/installed-agent.ts`, used by the Flo runner (`portal/src/setup/factory-flow.ts`) before Save and the owner's go wake Flo. Run on December 20, 2026 at 7:07 PM MST: the portal ran as its own process against a local factory fake on `127.0.0.1` whose agents are registered as `acme-*`, with no `PORTAL_*` id or company set, and a person signed in through the fake's factory sign-in. On `main` at `987705a`, saving Pantry List, submitting its PRD and **Tell Flo to go** woke `127-flow`, `127-archie` and `127-flow`, and the fake answered 404 each time ("Flo (127-flow) is not installed on the factory."). On #130 the portal read the agent list three times and woke `acme-flow`, `acme-archie` and `acme-flow`, and the fake answered 202 each time. The product page names the Archie that was woken (`acme-archie`). Not yet run on a deployed factory.

- **Identity.** The signed-in person's own factory authorization, as #29 requires. Sign-in keeps the factory
  access token and refresh token from the code exchange on the server, tied to the portal session. They are
  never sent to the browser, never written to disk, never logged and never stored on a product, lock or run
  record. Starting Flo puts no new secret into the portal (the optional read-only token for run checks is in section 7).
  Access tokens last 10 minutes, so the portal refreshes an
  expired one with the refresh token. Signing out forgets them.
- **Context for a go** (`input`):
  - `event`: `{ "type": "phase-start", "repo": <product repo>, "product": <product id> }`
  - `source`: `"product-portal"`
  - `go`: `{ "by": <owner's factory actor>, "at": <time> }`
  - `product`: `{ "id", "name", "kind", "purpose", "repos" }`
  - `map`: `{ "id", "revision", "approvedBy", "role", "lockedAt", "data": <the approved map revision> }`
  - `message`: a plain sentence telling Flo the owner approved the map and said go, and asking it to build
    and deploy the product with Cody, Rev, Thanos and Tessa.
- **Context for Save** (`input`): `event` `{ "type": "product-saved", "product": <product id> }`, `source`,
  `savedBy`, the same `product` block plus the team's tech lead and product manager, and a plain message
  asking Flo to onboard the product. For an existing product Flo is not woken by Save but once there is a code to check, and
  the context then holds `repoAccess`: she onboards it after the repo is shown to be the team's
  ([guided-setup.md](guided-setup.md), "A repo is registered only by someone who can write to it"). A brand-new product's repo is made with the person's GitHub sign-in before Flo is woken
  ([github-repo-setup.md](github-repo-setup.md)). For a brand-new product, the Save context also carries `fleetConfiguration`: the fleet
  configuration saved in guided setup (GitHub organization, repo naming rule, visibility, template, base
  branch, required checks and backlog tool), the same settings
  the local stand-in uses, so the saved configuration drives Flo's onboarding in the factory too.

### 4. What the portal records

| Factory answer | Recorded state | Shown to the owner |
|---|---|---|
| `202`/`200` with a run id, run `QUEUED` | `queued` | Flo is queued in the factory (run `<id>`). |
| `202`/`200` with a run id, other active state | `running` | Flo started in the factory (run `<id>`). |
| `202`/`200` with no run id | `failed` | The factory accepted the start but returned no run id. |
| `401` | `failed` | Your factory sign-in has expired. Sign in again, then tell Flo to go. |
| `403` | `failed` | The factory refused: you are not allowed to start Flo (`<flow>`). |
| `404` | `failed` | Flo (`<flow>`) is not installed on the factory. |
| `409` | `failed` | Flo (`<flow>`) is paused or isolated on the factory. |
| `402` | `failed` | The factory refused: Flo's budget is exceeded. |
| `412` | `failed` | Flo cannot start: a required secret is not bound on the factory. |
| `408`, `502` or `504`, or no answer after the start was sent | `unknown` | The factory did not confirm the start in time, so the portal cannot tell whether Flo started (section 6). |
| other error status | `failed` | The factory could not start Flo (HTTP `<status>`). |
| no factory authorization on this session | `failed` | The portal has no factory authorization for you. Sign in with the Agent Factory, then tell Flo to go. |
| the factory could not be connected to | `failed`, `later` | The factory could not be reached, so Flo was not started. The portal starts her when it is back. |

A failure never undoes the approval: the map stays locked. `402`, `408`, `409`, `429`, `5xx` and a factory that cannot be reached are marked `later`: the go counts, and the portal starts Flo by itself once it is allowed to ([Lost wakes](#lost-wakes)). After any other failure the first go is still to be given.

When the product or the locked map is read, the portal refreshes a recorded factory run from
`GET /api/v1/runs/:id` with the reader's factory authorization: end state `DONE` becomes `succeeded`, the
other end states become `failed` with the run's error, `QUEUED` stays `queued`, and the other states are
`running`. If the refresh fails, the last recorded state is shown. A run the factory does not know becomes `lost`
(section 7).

### 5. Local stand-in

The map page says what its button does: "Approve the revision the team agreed on. That locks it, and Flo
starts building."

Without a configured factory, the local stand-in (`LocalFlowRunner`) handles Save and go for development and
tests. Its records say "local stand-in" so nobody mistakes them for a factory run.

### 6. One go starts one run (intent, December 27, 2026)

**Intent.** When the factory's answer to a start is lost, the portal says it does not know, and telling Flo to go again
does not start a second paid run. The same holds for Save, for a submitted PRD, and for comments sent to Archie.

- **One key for one start.** The portal makes a random key for each start, writes it to `start-attempts.json` in the
  portal data folder before it asks the factory, and sends it as the `Idempotency-Key` header and as `startKey` in the
  wake input. A retry carries the same key. A certain answer (a run id, or a refusal) removes it.
- **`unknown`.** No answer after the start was sent, or a `408`, `502` or `504`, is recorded as `unknown`, not as not
  started. A factory the portal could not connect to never got the start, so that is still `failed`.
- **Before starting again** (Save, a PRD, or the portal's own start) the portal looks for a run that carries the key (`GET /api/v1/runs?agentId=<agent>`). When it
  finds one, that run is recorded and nothing is woken.
- **When it cannot tell**, it starts nothing for 15 minutes after the earlier start and says so. After that the person
  has been told to check the factory first, and going again starts Flo. This wait is what protects a factory that ignores
  the key and lists no runs. If the first run is still going after 15 minutes and the person goes again without
  checking, a second run does start.
- The same start asked for twice at the same moment is sent once, and both callers get its run.
- **A session's refresh token is used once at a time.** `portal/src/setup/factory-client.ts` refreshes for a session once,
  and every caller that waits gets the new token. The fleet admin check, the GitHub App checks, fleet readiness and the
  fleet budget use the same refresh.

**Needs factory support.** The portal does not assume the factory does either of these, and works without them:

- a wake with an `Idempotency-Key` it has seen returns that key's run instead of starting another;
- `GET /api/v1/runs?agentId=<agent>` lists that agent's runs with `runId`, `state`, and `idempotencyKey` or the wake
  `input`.

### 7. Stuck work raises an alert (intent, December 27, 2026)

**Intent.** The portal's record of a Flo or Archie run stays true when nobody has a page open, and a run that needs
someone raises an alert once.

`portal/src/fleet/run-reconciler.ts` checks every unfinished run: each product's Flo run, each
locked map's Flo run, each Archie run from a PRD, and each Archie run from comments. It checks when the portal starts and
then every 90 seconds, counted from the end of the last check. It only reads runs from the factory; its one other
call is the wake for lost work ([Lost wakes](#lost-wakes)). The portal
starts it when it begins to listen and stops it when it closes. Open starts (section 6) are kept across a portal
restart, and the portal starts Flo again after a `lost` run.

| Setting | Meaning |
|---|---|
| `PORTAL_RUN_CHECK_SECONDS` | Seconds between checks. Default 90. `0` turns the checks off, and with them the wakes for lost work. |
| `PORTAL_RUN_LIMIT_MINUTES` | Changes to the limits below, for example `WORKING=720,BLOCKED_FOR_HUMAN=60`. |
| `PORTAL_FACTORY_SERVICE_TOKEN_FILE` | File holding a factory token the portal reads runs with. Read again each time, so it can be replaced while the portal runs. |
| `PORTAL_FACTORY_SERVICE_TOKEN` | The same token as a value, when there is no file. |

**The service token is off unless configured.** Give it only `runs.read` and `ledger.read` in the factory. The portal uses it only to
read: it has no session, so it cannot start a run. With `ledger.read` it also reads what each run cost
([modules/cost/README.md](../modules/cost/README.md)); fleet setup shows whether it can, in the item **Run costs**. It is never written to a record, a log or a page. Without it
the portal reads the costs with the sign-in of someone of a product's team, while one of them is signed in. Otherwise
the checks read nothing and judge each run by its stored times, so the alert still comes, but a run that finished may be
reported as stuck until someone opens its page.

**What a page view stores.** A page asks the factory how its runs are going and shows the answer. It writes no file for a
run that is still going, moved on, is blocked, or is not known to the factory (`404`): the portal notes that in memory, and
the next check, or the next change to the same file, stores it. After a restart the page asks again. One thing is stored by
the view that sees it first, and only once: that a run ended, with its result, or that an unconfirmed start was found.
Without a service token a view is the only time the portal can read a run, so a result not stored then would be lost.
A page waits 2.5 seconds for these answers, then shows what it has; the read goes on and is there the next time.

**States.**

- `stuck`: the run stayed in one factory state for longer than its limit. It is still read, and it is `running` again
  when it moves on.
- `lost`: the factory answered `404` for the run, and still did at least a minute later. It is read for another day, and
  comes back if the factory finds it. The portal starts Flo again by itself.
- An `unknown` start (section 6) is looked for by its key. After its limit it raises an alert and stays `unknown`.

| Factory state | Limit |
|---|---|
| `QUEUED`, `BLOCKED_FOR_HUMAN`, `BLOCKED_BUDGET_EXCEEDED`, `BLOCKED_UNHEALTHY` | 30 minutes |
| `STARTING`, an `unknown` start | 15 minutes |
| `WORKING` | 6 hours |
| any other state | 1 hour |

The age is counted from when the portal first saw that state. A run recorded before this change is counted from the
first check, or for Archie from when it was submitted.

**The alert** is one log line, `ALERT stuck: <product>, <what>: <message>`, and a call to `onAlert`. The same problem
raises one alert, also after a restart. Sending alerts anywhere else, for example to chat, is not built.

**Needs factory support.** A token of its own for the portal that holds only `runs.read`. This repo does not know how the
factory issues one.
