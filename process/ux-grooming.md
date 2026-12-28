<!-- rule-owner: agent -->
<!-- rule-for: flow, ux-designer -->
# UX criteria at grooming

When a fleet has a UX Designer configured, Flo brings that agent into grooming for a story that adds a new
screen. The story then carries Given / When / Then UX acceptance criteria that map to browser tests, plus a
request for a mockup of the new screen. This file is the grooming path only. The optional role itself, and the
UX verdict on pull requests, are separate.

The shared config key is `fleet.uxDesigner` (optional, off when unset or `null`). An object turns the role on.
See [tunables.md](tunables.md) and [roles.md](roles.md).

## When Flo wakes the UX Designer

Grooming sits after a story is drafted and before the Definition of Ready check
([workflow.md](workflow.md)).

Flo wakes the UX Designer when **both** of these hold:

1. `fleet.uxDesigner` is set (an object; unset or `null` means the role is off).
2. The story **adds a new screen**.

A story adds a new screen when any of these is true:

- The header has `ui.new_screen: true`.
- The title, goal, design lens, or an in-scope item says the story adds a new screen or a new page
  (for example "adds a new screen", "new page").

A change to an existing screen, a backend-only story, or a story whose design lens is "no user-facing change"
does not add a new screen. Flo does not wake the UX Designer for those stories on this path.

When `fleet.uxDesigner` is unset, Flo skips the wake. Grooming and the Definition of Ready stay as they are
today: no UX step, and nothing waits on UX criteria or a mockup request.

## What the UX Designer adds
<!-- rule-for: ux-designer -->

On that wake the UX Designer writes onto the story (header and body), in place:

1. **UX acceptance criteria.** At least one criterion, each written as **Given / When / Then**, each
   `verify: e2e` so it maps to a browser test. The criteria name what a person or a browser test sees on the
   new screen: the primary content, and the empty state when the story has one. Vague results ("works well",
   "is user-friendly") are not criteria.
2. **A mockup request** for the new screen: the screen name, that the reason is a new screen, and status
   `requested`. The request is enough for this grooming slice. The mockup file itself is not required here.

The UX Designer does not sign the story, does not mark it Ready, and does not make product decisions that
belong to the product owner.

A second grooming wake on the same story updates the UX section in place. It does not duplicate criteria or
the mockup request.

## Definition of Ready, when the UX Designer is configured

When `fleet.uxDesigner` is set and the story adds a new screen, the story is not Ready until:

- it has at least one UX acceptance criterion in Given / When / Then form with `verify: e2e`, and
- it has a mockup request for that new screen.

When `fleet.uxDesigner` is unset, this check does not run.

## Demo
<!-- rule-for: none -->

Put a story that adds a new screen into grooming on a fleet with `fleet.uxDesigner` set. Flo wakes the UX
Designer. Read the groomed story: it has Given / When / Then UX criteria that map to browser tests, and a
request for a mockup of the new screen.

Reference checker and applier: `portal/src/uxgroom/` (`node portal/src/uxgroom/cli.ts`).
