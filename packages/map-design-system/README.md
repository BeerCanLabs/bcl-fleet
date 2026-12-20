# Map design system

Renders existing valid `initiative-map` and `epic-map` JSON as self-contained HTML. The same JSON and theme produce byte-identical pages.

This package is epic #42. Phase 1 renders both map types. Phase 2 adds the `sdlc-map` CLI: validate a folder of maps, build the pages, and upgrade pages without changing the JSON.

```bash
./sdlc-map validate packages/map-design-system/examples/onboarding-maps
./sdlc-map build packages/map-design-system/examples/onboarding-maps --out /tmp/maps-html
./sdlc-map upgrade packages/map-design-system/examples/onboarding-maps --out /tmp/maps-html
```

`validate` accepts a folder or one map file. `build` writes one HTML page per map. An initiative page links each epic to that epic's map, with breadcrumbs and keyboard navigation. `upgrade` rebuilds the pages with the current design system and leaves the JSON files unchanged.

A small file renderer is still available:

```bash
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/epic-25-portal-setup.json - /tmp/epic-25.html
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/initiative-onboarding-planning.json - /tmp/initiative.html
```

Layout and page behavior:

- Phases are columns, one card wide. Initiative maps use a wide desktop layout.
- Parallel demos in the same phase stack vertically.
- A merge point is a centered choke among the lanes that feed it.
- Lane labels and titles wrap.
- Clicking a demo shows its text in the visible sidebar and does not scroll the page.
- Clicking an epic on a built initiative page opens that epic's map.
- Displayed headings use initiatives, epics, phases, slices, merge points, and demos.

Skill packaging is the later demo and is not part of this slice.
