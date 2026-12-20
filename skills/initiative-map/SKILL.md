---
name: initiative-map
description: Turn a multi-epic PRD into a validated Initiative Map JSON file and render it with the shared sdlc-map CLI and map design system. An initiative map is informational and has no approval gate.
---

# Initiative map

Skill source for map authoring is BeerCanLabs/intent-map. This fleet skill writes `initiative-map-v1` JSON and then validates and renders it with the **same** `sdlc-map` CLI and `packages/map-design-system` that local command-line users run. Do not draw a private SVG or HTML renderer.

The hierarchy is Initiative, then Epics, then Slices and their Demos. Headings on the rendered page say **Phase**, never Layer. Initiative maps use a wide desktop layout.

## What an Initiative is

- Create an Initiative only when a body of work needs **2 or more Epics** to deliver one coherent outcome.
- If the PRD fits cleanly inside 1 Epic, skip the Initiative and write the Epic Map directly.
- Split into multiple Initiatives only when one document bundles unrelated outcomes with separate dependency graphs.
- Do not dump a whole backlog into one Initiative Map.

An Initiative Map is informational only. Approval happens on each Epic Map.

## How you cut the map

1. Name the initiative and the outcome the epics deliver together.
2. Lay parallel tracks down the left. Add a merge row where those tracks converge.
3. Place each epic on a track and in the Phase its edges force. An epic with nothing before it is Phase 1.
4. Point `epic_map` at each epic's own JSON map, in the same folder.
5. Validate the folder, then build. Clicking an epic on the initiative page opens that epic map.

## Validate and render

Fleet agents and local users share one CLI:

```bash
./sdlc-map validate path/to/maps
./sdlc-map build path/to/maps --out rendered
```

The skill entry point calls that same CLI:

```bash
node skills/initiative-map/cli.ts validate path/to/maps
node skills/initiative-map/cli.ts render path/to/maps --out rendered
```

The same folder and theme produce byte-identical HTML through the skill and through `./sdlc-map`. Built initiative pages link each epic to that epic's map, with breadcrumbs and keyboard navigation.

## Packaged skill

`node scripts/pack-skill.mjs initiative-map` writes a tarball that includes this skill, the `sdlc-map` CLI, and the map design system. After unpacking, render with the packaged CLI so the page matches a local `sdlc-map build`.
