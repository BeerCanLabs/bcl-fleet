# Phase <n> of epic #<epic>: started <date> (<start>, owner's time zone)

**Phase issue:** #<n>  **Status:** in progress | In Review | Done
**Product:** <product id>  **Config version:** <n>
**Epic map:** #<epic> version <n>, approved  **Phase:** <n> of <total> (longest chain)
**Time box:** <phase.duration_hours or "unset">  **Budget:** <phase.budget_usd or "no cap">  **Warn at:** <phase.budget_warn_pct>%

## Working at end of this phase (copied from the approved map)
<one plain line, exactly as on the epic map>

## Planned (Ready stories; fit to the time box only when one is set)
| Slice (Demo n) | Story | Size (h) | Depends on (accepted) | Signed version |
|---|---|---|---|---|
| Demo <n> · <name> | #<story> | | | |

**Estimated hours:** <sum of size_hours>  **Time box:** <phase.duration_hours or "unset">

When the time box is unset, the estimate is a forecast for the owner. Do not drop, trim, or split stories to fit a clock.
When it is set, the stories above are the ones expected to finish inside it.

## Spend
- At planning: $0
- Warnings posted: <time, amount>
- At close: $<amount> of $<budget>

## Slice demos (live; the owner accepts each slice)
| Slice (Demo n) | Story | Merged | Deployed + smoke (or n/a if the product does not deploy) | PO accepted |
|---|---|---|---|---|
| Demo <n> · <name> | #<story> | | | |

A slice may start once every slice it depends on is accepted. It does not wait for unrelated slices in an earlier phase.
With no time box, the phase runs until these demos are accepted.

## Retro
- Carried over and why:
- Spend versus budget:
- Change to process or config (link the PR or config version):

## Status

**Done:** <what is finished, in plain words>
**Next:** <what the next session should do>
**Branch:** <branch name, or none>
