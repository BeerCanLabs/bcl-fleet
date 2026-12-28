# Map design system

Renders existing valid `initiative-map` and `epic-map` JSON as self-contained HTML. The same JSON and theme produce byte-identical pages.

This package is epic #42. Phase 1 renders both map types. Phase 2 adds the `sdlc-map` CLI: validate a folder of maps, build the pages, and upgrade pages without changing the JSON. Phase 3 packages the epic-map and initiative-map skills so fleet agents and local command-line users share that CLI.

```bash
./sdlc-map validate packages/map-design-system/examples/onboarding-maps
./sdlc-map build packages/map-design-system/examples/onboarding-maps --out /tmp/maps-html
./sdlc-map upgrade packages/map-design-system/examples/onboarding-maps --out /tmp/maps-html
```

`validate` accepts a folder or one map file. It applies the same rules as the intent map skill's own validator and prints `WARN` for a slice that waits for another slice ([docs/archie-intent-map.md](../../docs/archie-intent-map.md), section 9). The sample maps both must agree on are in [conformance/cases.json](conformance/cases.json). `build` writes one HTML page per map. An initiative page links each epic to that epic's map, with breadcrumbs and keyboard navigation. `upgrade` rebuilds the pages with the current design system and leaves the JSON files unchanged.

A small file renderer is still available:

```bash
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/epic-25-portal-setup.json - /tmp/epic-25.html
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/initiative-onboarding-planning.json - /tmp/initiative.html
```

Layout and page behavior:

- Phases are columns, one card wide. Initiative maps use a wide desktop layout.
- Parallel demos in the same phase stack vertically.
- A merge point is a centered choke among the lanes that feed it. Merge demos that share a phase stack below it without overlapping.
- Lane labels and titles wrap.
- Clicking a demo shows its text in the visible sidebar and does not scroll the page.
- Clicking a slice or a dependency arrow shows that text in the same sidebar.
- Clicking an epic on a built initiative page opens that epic's map.
- Displayed headings use initiatives, epics, phases, slices, merge points, and demos.
- In the Product Portal, any team member can comment on an epic, slice, demo, or dependency. Each comment stays anchored to the target it names.

The epic-map and initiative-map skills call this same CLI. Pack a skill with `node scripts/pack-skill.mjs epic-map` or `node scripts/pack-skill.mjs initiative-map`. Each tarball includes `sdlc-map` and this design system, so a skill render matches a local `./sdlc-map build`.
