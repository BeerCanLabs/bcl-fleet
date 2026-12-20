# modules/

Optional packages. A module lives at `modules/<name>/` with its entry at `modules/<name>/index.ts`.

- Only the deployment turns a module on, by listing its name under `modules` in fleet configuration
  (`FLEET_CONFIG` JSON, or `FLEET_MODULES` as a comma-separated list).
- The loader in [`harness/modules.ts`](../harness/modules.ts) is the only way core reaches a module.
  With no module listed, nothing is imported.
- Core files must not import a module package.

## cost

The cost module is optional. When it is listed, the product record gains `costCenter` and `biller`,
and the FinOps engine, skill, agent registration and name setting load from this package.
When it is not listed, those fields are absent and the package is not loaded.

Later cost-module work (charges, approvals, and the fleet-unchanged check) is out of this slice.
