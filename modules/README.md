# modules/

Optional packages. A module lives at `modules/<name>/` with its entry at `modules/<name>/index.ts`.

- Only the deployment turns a module on, by listing its name under `modules` in fleet configuration
  (`FLEET_CONFIG` JSON, or `FLEET_MODULES` as a comma-separated list).
- The loader in [`harness/modules.ts`](../harness/modules.ts) is the only way core reaches a module.
  With no module listed, nothing is imported.
- Core files must not import a module package.

## cost

The cost module is optional. When it is listed, the product record gains `costCenter`, `costCenterOwner` and `biller`,
and the FinOps engine, skill, agent registration, name setting, estimates, billing approval and charges load from this package.
When it is not listed, those fields are absent, the package is not loaded, and a product run shows no estimate, billing approval or charge.
