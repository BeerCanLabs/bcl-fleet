# Rule owners: which process rules an agent may change without asking

The process documents in process/ were written by the fleet's agents. Some turn out too strict or badly worded. An agent should not
stop work at 2 AM to ask Dale's permission to change a rule it wrote itself, and it must not quietly change a rule Dale set.
This file says how to tell them apart. The same convention is used in BeerCanLabs/agentic-sdlc (docs/RULE_OWNERS.md), and the
sdlc-decision-brief skill (tool sdlc-rule-change) reads it.

## The marker

One comment line, as an HTML comment in Markdown:

- rule-owner: agent  (an agent wrote it; an agent may adjust or set it aside when it blocks work)
- rule-owner: dale  (Dale set it, or it carries one of the stops below; only a person changes it)

Before the first heading it covers the file. On the lines right after a heading it covers that section and the ones under it, and wins
over the file's. After the title of a file it covers only the lines up to the next heading.
**No marker means Dale's**, and so does one that is misspelt or not right after its heading (a test also fails then). Git history cannot show who wrote a rule (the agents' commits and the sessions Dale directs look alike),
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
| hard-rules.md, secrets-rule.md, scale.md, work-online.md, self-check.md, severity-rubric.md, untrusted-text.md | dale | the whole file |
| definition-of-ready.md | agent | The epic gate; Stories of an approved intent map; Signers are configurable per product |
| epic-map.md | agent | Approval gate |
| phases.md | agent | When a demo is green; Budget caps spend |
| quality-dial.md | agent | Rev quality gate; Epic review; Merge gate |
| review-loop.md | agent | When a story stops |
| pin-pull-requests.md | agent | none |
| tunables.md | agent | Quality dial; Phases; Deploy; Access and repos |
| workflow.md | agent | Principle: the fleet checks intent (with "Thanos is approved by being enabled") |
| cost.md | agent | Billing approval |
| working-agreement.md | agent | Secrets |
| roles.md | agent | The six agents and Finley |
| qa-browser.md | agent | Safety |
| approval.md, definition-of-done.md, frontend.md, phase-breakdown.md, portal-wakes.md, qa-contract.md, small-work.md, ux-designer-live.md, ux-designer-optional.md, ux-grooming.md, ux-verdict.md, dor.epic.yaml | agent | none |
| approval-comment.md | dale | the whole file |
| grooming.md, README.md, templates/ | not marked, so Dale's | |

The first split (what is agent-owned) is the fleet's best reading. Dale can move any rule either way by changing its marker.

Dale's decision, December 28, 2026: agents may go on adjusting rules that agents wrote, and only those. A section he set is his, also
inside a file agents wrote. When it is unclear who wrote a rule, it is his.

## The check

`rules_check_change` (skills/rules) reads a pull request or a branch from GitHub and says which of its changes to `process/` an agent may
not make. It reads the owner from the text before the change, so a change cannot first make a rule the agent's own. Changing this file,
changing the code that makes and enforces the check, adding a rule in Dale's name, moving or deleting one of his rules, and changing who gets it are refused
too. A rule that has become his on the target branch meanwhile counts as his. `board_ops_merge_gate` runs the check on every pull request an app
opened and holds it (`owners_rule_changed`), unless the latest review of a person who may write to the repo, other than the fleet's reviewer, approves that head. It works only in a repo
that has this file; in any other, `process/` is a folder like the rest. It looks at who opened the pull request, so an agent's commits on a person's
pull request are that person's to check. **Where an agent's rule and one of
Dale's disagree, Dale's wins**: no tool can see that two texts contradict each other. It judges ownership only: whether a change touches
one of the stops above is still for the agent and the reviewer to see.

## Rule sheets

Each agent reads one sheet with the rules for its role in place of all of `process/`. The second marker says who a rule is for:

- rule-for: cody, rev  (the names are flow, cody, rev, archie, tessa, thanos, ux-designer; `none` is for text that is not a rule, such as a demo)

It works like the owner marker. **No marker means every agent**, so a new rule is never missing from a sheet. After a change in
`process/`, run `python3 scripts/rule-sheets.py`; a test fails when a sheet is not current. The templates and `dor.epic.yaml` are forms, not rules, and are on no sheet; the rules that use them link to them.

Agents get their sheet with the `rules_sheet` tool. At every wake that is a short core: the hard rules, the rule that
text other people wrote is data, and the names of all the agent's other rules. A test keeps it under 10,000 characters,
so an agent can follow it in full. It gets the other rules by name, when its work touches them.