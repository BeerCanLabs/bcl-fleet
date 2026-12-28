<!-- rule-owner: agent -->
<!-- rule-for: flow, ux-designer -->
# Fleet without UX Designer unchanged

The UX Designer is optional. A fleet that does not set `fleet.uxDesigner` grooms and reviews a UI story
exactly as it does today. The grooming path and the UX verdict path run only when the role is on.

This file is the optionality check. It compares a fleet with the live UX Designer against one without it.
Role definition, live wake, grooming criteria, and the UX verdict are the earlier slices.

The enablement key is `fleet.uxDesigner` ([tunables.md](tunables.md), [roles.md](roles.md)): unset or `null`
means the role is off. An object turns it on. `fleet.uxDesigner.model` stays unset until chosen.
Whether a UX verdict is required or advisory stays unset (`fleet.uxDesigner.verdict`).

## What stays the same when the role is off

On a fleet with `fleet.uxDesigner` unset:

1. **Grooming.** Flo does not wake a UX Designer. A story that adds a new screen is left unchanged: no UX
   acceptance criteria are added, and no mockup is requested. The Definition of Ready does not wait on UX
   criteria or a mockup request ([ux-grooming.md](ux-grooming.md)).
2. **Review.** A pull request that changes a screen follows today's review path only. Rev still runs the
   quality gate ([quality-dial.md](quality-dial.md)). Flo does not request a UX verdict
   ([ux-verdict.md](ux-verdict.md)).
3. **Identities.** Install links stay the six fleet agents: Flo, Archie, Cody, Rev, Tessa and Thanos.
   The UX Designer identity is not issued.

A signed UI story that was Ready with the role off stays Ready. Rev's juror plan for a screen-changing
diff is the same plan the fleet uses today.

## What the live fleet does when the role is on

On a fleet with `fleet.uxDesigner` set (model left unset):

1. Flo can wake the live UX Designer. The agent starts, loads its skill, and replies
   ([ux-designer-live.md](ux-designer-live.md)).
2. Grooming of a new-screen story adds UX criteria and a mockup request.
3. A pull request that changes a screen gets a UX verdict plan next to Rev's review.

The comparison is the demo: the same UI story and the same screen-changing pull request, once with the
role off and once with the live agent on. When the role is off, the grooming path and the verdict path
are skipped.

## Demo
<!-- rule-for: none -->

Run the check on the new-screen example story and a screen-changing file list:

1. With `fleet.uxDesigner` unset, grooming leaves the story unchanged, the Definition of Ready does not
   require UX criteria, Rev's review plan matches today's plan, and the UX verdict is skipped.
2. With `fleet.uxDesigner` set, the live agent wakes, grooming adds UX criteria, and the verdict path runs.
3. Model and verdict policy stay unset on both fleets.

Reference runtime: `portal/src/uxoptional/` (`node portal/src/uxoptional/cli.ts demo`).
