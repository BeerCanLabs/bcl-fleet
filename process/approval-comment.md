<!-- rule-for: flow, archie -->
# Approval comment format

The only way a person records a grooming decision on an epic, a story, or an epic map. The `sdlc-trio` skill writes
it after the person gives an explicit instruction in that session. Counting whether the comment is from a required
role, and whether it is still current, is the approve slice (`product.approval_rule`); this file only defines the
text the skill posts.

```
FLEET-APPROVAL v1
item: <issue or ticket key>
level: epic | story | epic_map
role: product | design | engineering
decision: approve | na | changes
version: <12 hex characters>
```

Then any free text. For `changes`, the text says what to change.

- `version` is the first 12 hex characters of the SHA-256 of the item's title and body, joined by a newline, with
  trailing whitespace trimmed from each line.
- `na` is allowed only for the dimension the role owns (for example `design` on a story with no user-facing change).
- A later comment from the same person for the same item and role replaces the earlier one.
- The skill never posts this comment unless the person explicitly asked for that decision to be recorded in the
  same session. A general "looks good" is not that instruction.
