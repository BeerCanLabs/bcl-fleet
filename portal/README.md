# portal/ (Product Portal skeleton)

Reference implementation of the Product Portal contract in `MLP.md`. Harness-neutral TypeScript, one runtime
dependency (`yaml`). Runs on Node 22.18+ with native type stripping; no build step needed to run or test.

```
npm install
npm test          # node --test
npm run typecheck # tsc --noEmit
node src/server.ts                          # UI + JSON API stub on :8787
# Admin settings: http://localhost:8787/ui/admin/settings
# Brand-new product plan: http://localhost:8787/ui/setup
node src/dor/cli.ts ../process/templates/examples/story.example.md   # DoR check
```

| Area | File | Status |
|---|---|---|
| Per-product config: schema, defaults, validation, clamp | `src/config/schema.ts` | Done; must match `process/tunables.md` |
| Config store (versioned) + resolver with last-resolved fallback | `src/config/store.ts` | In-memory and JSON-file stores done; a database store is the deployment's job |
| Secret-shape rejection on every write | `src/secrets/detect.ts` | Done (pattern list; extend per adopter) |
| Product registration model + registry (`ProductRegistry` from `access/interface.ts`) | `src/registry/product.ts` | In-memory only |
| DoR checker (schema, observable criteria, signers per config) | `src/dor/` | Done |
| Install links per agent identity (Flow, Cody, Rev, Archie if enabled) | `src/github/identities.ts` | Done; `state` nonce issuing/verification is stubbed (random UUID, not stored) |
| Green check per identity per repo | `src/github/validate.ts` | Done against the `InstallationInspector` interface |
| Standalone adapter (app JWT client + `TokenBroker` probe) | `src/github/adapters/standalone.ts` | Wiring done; `AppClient` (JWT signing) is a stub interface for the adopter |
| Factory adapter (gatekeeper delegates) | `src/github/adapters/factory.ts` | Wiring done; `GatekeeperClient` supplied by the harness |
| Fleet admin settings (company name, cloud, new-product GitHub and board rules) | `src/admin/` | Done; names and rules only, never secrets |
| Registration UI + JSON API | `src/ui/registration.html`, `src/server.ts` | Stub: no auth (deployment adds its sign-in), no setup-URL callback, in-memory registry |
| Admin settings and new-product plan pages | `src/ui/html.ts`, `/ui/admin/settings`, `/ui/setup` | Admin saves settings and sees them; a missing setting is named on brand-new product setup |

Rules this package follows: no secrets in files or config (writes with secret-shaped values return `secret_rejected`),
no harness host names or ids, every tunable comes from config with code defaults.
