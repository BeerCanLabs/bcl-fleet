# Map design system

Renders existing valid `initiative-map` and `epic-map` JSON as self-contained HTML. The same JSON and theme produce byte-identical pages. This package is the phase 1 demo of epic #42: the design system renders both map types.

The later `sdlc-map` CLI and skill packaging are out of scope here. A small file renderer is included so a page can be produced from a map file:

```bash
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/epic-25-portal-setup.json - /tmp/epic-25.html
node packages/map-design-system/src/render-file.ts packages/map-design-system/examples/initiative-onboarding-planning.json - /tmp/initiative.html
```

Layout:

- Phases are columns, one card wide.
- Parallel demos in the same phase stack vertically.
- A merge point is a centered choke among the lanes that feed it.
- Lane labels and titles wrap.
- Click a card to open the detail panel.
