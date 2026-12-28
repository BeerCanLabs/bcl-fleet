<!-- rule-owner: agent -->
<!-- rule-for: flow, ux-designer -->
# UX Designer agent is live

When `fleet.uxDesigner` is set, Flo can wake the UX Designer. The agent starts, loads
[skills/ux-designer](../skills/ux-designer/), and replies. Its permissions show it cannot merge or deploy.

This file is the live-agent path only. Grooming criteria and the UX verdict on pull requests are separate slices.

The enablement key is `fleet.uxDesigner` ([tunables.md](tunables.md), [roles.md](roles.md)): unset or `null` means
the role is off. Setting `fleet.uxDesigner` to an object turns the role on.

## When Flo wakes the UX Designer

Flo wakes the UX Designer only when `fleet.uxDesigner` is set. The wake is one event, `ux-designer-wake`
([harness/contract.md](../harness/contract.md)).

When `fleet.uxDesigner` is unset, Flo does not wake a UX Designer. A fleet that does not set the role works as it
does today.

## What the agent does on that wake
<!-- rule-for: ux-designer -->

1. **Starts** as its own identity (`uxDesigner`).
2. **Loads its skill** from `skills/ux-designer/` (`SKILL.md` and `skill.yaml`). The loaded skill id is `ux-designer`.
3. **Replies** with one agent message ([harness/schemas/agent-message.schema.json](../harness/schemas/agent-message.schema.json)):
   status `done`, a short summary, and outputs that name the loaded skill, the configured model (or unset), and
   the identity's permissions.

The reply is enough for this slice. Adding UX criteria at grooming and posting a UX verdict are later wakes.

## Permissions: no merge, no deploy

The UX Designer identity is granted only what the role needs to comment and post a verdict
([portal/src/github/identities.ts](../portal/src/github/identities.ts)):

| Permission | Level | Why |
|---|---|---|
| `metadata` | read | Identify the repo |
| `contents` | read | Read files. Write would allow a merge |
| `issues` | write | Comment on stories |
| `pull_requests` | write | Comment a verdict |

It is not granted `contents: write` and it is not granted `actions`. Those are the merge and deploy rights.

On a live wake the reply lists those permissions and states `can_merge: false` and `can_deploy: false`. A request
to merge or deploy is refused (`merge_refused` / `deploy_refused`). The agent never merges, deploys, or makes
product decisions that belong to the product owner.

## Model stays unset until chosen
<!-- rule-for: ux-designer -->

Which model the UX Designer runs on is still an open decision. `fleet.uxDesigner.model` stays `null` until the
product or instance chooses one. This path does not invent a model. A configured model id is passed through as
given. The agent still starts, loads its skill, and replies when the model is unset.

Whether a UX verdict is required or advisory is also still undecided (`fleet.uxDesigner.verdict` stays unset).

## Demo
<!-- rule-for: none -->

On a fleet with `fleet.uxDesigner` set (model left unset):

1. Flo wakes the UX Designer.
2. The agent starts, loads the `ux-designer` skill, and replies.
3. The reply and the permission report show it cannot merge or deploy.

Reference runtime: `portal/src/uxdesigner/` (`node portal/src/uxdesigner/cli.ts demo`).

A fleet that does not set `fleet.uxDesigner` is checked separately: grooming and review stay as they are
today ([ux-designer-optional.md](ux-designer-optional.md)).
