# Rule owners: which process rules an agent may change without asking

The process documents in process/ were written by the fleet's agents. Some turn out too strict or badly worded. An agent should not
stop work at 2 AM to ask Dale's permission to change a rule it wrote itself, and it must not quietly change a rule Dale set.
This file says how to tell them apart. The same convention is used in BeerCanLabs/agentic-sdlc (docs/RULE_OWNERS.md), and the
sdlc-decision-brief skill (tool sdlc-rule-change) reads it.

## The marker

One comment line, as an HTML comment in Markdown:

- rule-owner: agent  (an agent wrote it; an agent may adjust or set it aside when it blocks work)
- rule-owner: dale  (Dale set it, or it carries one of the stops below; only a person changes it)

Before the first heading it covers the file. On the line right after a heading it covers that section, and wins over the file's.
**No marker means Dale's.** Git history cannot show who wrote a rule (the agents' commits and the sessions Dale directs look alike),
so the safe default protects the rule and a rule becomes agent-owned only by being marked.

## What an agent does

| Owner | The rule blocks work | The agent |
|---|---|---|
| agent | and the change touches none of the stops | Adjusts or sets it aside, keeps going, and records what changed and why: a note on the pull request or issue and a line in the run report. If the rule's file itself should change, the same pull request changes it. |
| dale | any | Stops that piece of work and asks with a decision brief. Unrelated work goes on. |
| either | the change touches a stop | Stops and asks with a decision brief. |

The stops, whoever wrote the rule: secrets, force-push, branch protection or admin override, anything belonging to Frontline
Education, budgets, and spending money.

## Who owns what in process/

| File | Owner | Dale's sections inside it |
|---|---|---|
| hard-rules.md, secrets-rule.md, scale.md, work-online.md | dale | the whole file |
| definition-of-ready.md | agent | The epic gate; Signers are configurable per product |
| epic-map.md | agent | Approval gate |
| phases.md | agent | Budget caps spend |
| quality-dial.md | agent | Rev quality gate; Merge gate |
| review-loop.md | agent | When a story stops |
| pin-pull-requests.md | agent | none |
| tunables.md | agent | Deploy; Access and repos |
| definition-of-done.md, phase-breakdown.md, roles.md, workflow.md, grooming.md, qa-contract.md, frontend.md, severity-rubric.md, working-agreement.md, dor.epic.yaml | agent | Recording a decision; Only approved epics move on |
| approval-comment.md | dale | the whole file |
| README.md, templates/ | not marked, so Dale's | |

The first split (what is agent-owned) is the fleet's best reading. Dale can move any rule either way by changing its marker.
