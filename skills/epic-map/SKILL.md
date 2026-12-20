---
name: epic-map
description: Turn a PRD or conversation into a validated Epic Map JSON file and render it with the shared sdlc-map CLI and map design system. Use when work fits in one epic.
---

# Epic map

Skill source for map authoring is BeerCanLabs/intent-map. This fleet skill writes the same `epic-map` JSON and then validates and renders it with the **same** `sdlc-map` CLI and `packages/map-design-system` that local command-line users run. Do not draw a private SVG or HTML renderer.

An Epic Map (`epic-map-v2` or `epic-map-v3`) is the picture the product team approves before any story from that epic starts. Headings on the rendered page say **Phase**, never Layer.

## When to use this skill

- **1 cohesive client-facing outcome** → write an Epic Map.
- **2 or more independently shippable epics** for one shared outcome → use the initiative-map skill, plus one Epic Map per epic.
- One epic needs no Initiative wrapper.

## How you cut the map

1. Name the epic and its client-facing outcome.
2. Lay slices down the left as lanes. Add a merge row where parallel work has to meet.
3. Put each demo on a lane and in the Phase its edges force. A demo with nothing before it is Phase 1. Every other demo is Phase 1 plus the longest chain of demos it depends on.
4. Number demos 1..N in phase order.
5. Write the demo line and the observable walkthrough. Clicking a demo shows that text in the visible sidebar and does not scroll the page.
6. Classify each action DETERMINISTIC or INTERACTIVE. Any UI step, anything meant for human eyes, and any gray area is INTERACTIVE.
7. Write each edge with the intent the next demo may rely on.
8. Validate, then render. Fix every error before showing the page.

## Validate and render

Fleet agents and local users share one CLI:

```bash
./sdlc-map validate path/to/epic.json
./sdlc-map build path/to/epic.json --out rendered
```

The skill entry point calls that same CLI:

```bash
node skills/epic-map/cli.ts validate path/to/epic.json
node skills/epic-map/cli.ts render path/to/epic.json --out rendered
```

The same JSON and theme produce byte-identical HTML through the skill and through `./sdlc-map`. Pages are self-contained and embed their source JSON.

YAML `epic-map-v1` files still use the repo checker in `process/epic-map.md`. JSON maps always go through `sdlc-map`.

## Packaged skill

`node scripts/pack-skill.mjs epic-map` writes a tarball that includes this skill, the `sdlc-map` CLI, and the map design system. After unpacking, render with the packaged CLI so the page matches a local `sdlc-map build`.

## Revision loop

The first render is a draft. Patch only what changed, keep stable ids, bump `version`, re-validate, and re-render until the product team approves the map. Only a human on the product team applies `epic-map:approved`.
