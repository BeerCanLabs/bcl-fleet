# portal/ (Product Portal skeleton)

Reference implementation of the Product Portal contract in `MLP.md`. Harness-neutral TypeScript, one runtime
dependency (`yaml`). Runs on Node 22.18+ with native type stripping; no build step needed to run or test.

```
npm install
npm test          # node --test, 102 tests
npm run typecheck # tsc --noEmit
node src/server.ts                          # UI + JSON API stub on :8787
FLEET_MODULES=cost node src/server.ts       # same, with the optional cost module listed (FinOps included)
node src/dor/cli.ts ../process/templates/examples/story.example.md   # DoR check
```

| Area | File | Status |
|---|---|---|
| Per-product config: schema, defaults, validation, clamp | `src/config/schema.ts` | Done; must match `process/tunables.md` |
| Config store (versioned) + resolver with last-resolved fallback | `src/config/store.ts` | In-memory and JSON-file stores done; a database store is the deployment's job |
| Secret-shape rejection on every write | `src/secrets/detect.ts` | Done (pattern list; extend per adopter) |
| Product registration model + registry (`ProductRegistry` from `access/interface.ts`) | `src/registry/product.ts` | In-memory only. Cost center and biller appear only when the cost module is listed |
| DoR checker (schema, observable criteria, signers per config) | `src/dor/` | Done |
| Install links per agent identity (Flow, Cody, Rev, Archie if enabled) | `src/github/identities.ts` | Done; `state` nonce issuing/verification is stubbed (random UUID, not stored) |
| Green check per identity per repo | `src/github/validate.ts` | Done against the `InstallationInspector` interface |
| Standalone adapter (app JWT client + `TokenBroker` probe) | `src/github/adapters/standalone.ts` | Wiring done; `AppClient` (JWT signing) is a stub interface for the adopter |
| Factory adapter (gatekeeper delegates) | `src/github/adapters/factory.ts` | Wiring done; `GatekeeperClient` supplied by the harness |
| Registration UI + JSON API | `src/ui/registration.html`, `src/server.ts` | Stub: no auth (deployment adds its sign-in), no setup-URL callback, in-memory registry |
| Finished-run charges to a product cost center (cost module on) | `modules/cost/charges.ts` | In-memory ledger. `POST /api/runs/finish` charges when the fleet lists `cost`; `GET /api/cost-centers/:id/charges` reads them. Module off charges nothing and hides the charge route. |
| Billing approval, activation, start check, team cost approval | `modules/cost/billing.ts` | With `cost` listed: `POST /api/products/:id/billing/approve`, `POST .../activate`, `POST /api/runs/start`, `POST .../costs/:runId/approve`. Activation and start require approved billing on the product cost center. Module off skips those checks and hides billing routes. The latest Finley estimate is attached to the cost the team signs off. |
| Finley estimates from live factory models and catalog prices | `modules/cost/estimates.ts`, `modules/cost/factory.ts` | `POST /api/products/:id/estimates` asks Finley when the module is on. Role models come from each agent's live factory configuration; prices come from the factory model list; the estimate names those sources. A missing price fails and names the model. Tests inject a factory double. Module off has no estimate route. |

Rules this package follows: no secrets in files or config (writes with secret-shaped values return `secret_rejected`),
no harness host names or ids, every tunable comes from config with code defaults.
