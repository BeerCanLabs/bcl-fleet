# portal/ (Product Portal skeleton)

Reference implementation of the Product Portal contract in `MLP.md`. Harness-neutral TypeScript, one runtime
dependency (`yaml`). Runs on Node 22.18+ with native type stripping; no build step needed to run or test.

```
npm install
npm test          # node --test
npm run typecheck # tsc --noEmit
node src/server.ts                          # UI + JSON API stub on :8787
node src/dor/cli.ts ../process/templates/examples/story.example.md   # DoR check
node src/grooming/cli.ts view ../process/templates/examples/story.example.md --role design
node src/grooming/cli.ts propose ../process/templates/examples/prd.example.md --role product
node src/grooming/cli.ts breakdown --product widget-shop --epic 1 --data .portal-data   # refused until approved
node src/quality/cli.ts --product widget-shop --team team.yaml story.md  # quality loop Ready check
```

| Area | File | Status |
|---|---|---|
| Per-product config: schema, defaults, validation, clamp | `src/config/schema.ts` | Done; must match `process/tunables.md` |
| Config store (versioned) + resolver with last-resolved fallback | `src/config/store.ts` | In-memory and JSON-file stores done; a database store is the deployment's job |
| Secret-shape rejection on every write | `src/secrets/detect.ts` | Done (pattern list; extend per adopter) |
| Product registration model + registry (`ProductRegistry` from `access/interface.ts`) | `src/registry/product.ts` | In-memory only |
| DoR checker (schema, observable criteria, signers per config) | `src/dor/` | Done |
| Quality loop Ready check (each story against the product's own DoR; signatures use the approval count) | `src/quality/` | Done |
| Grooming role views and explicit-instruction approval posting | `src/grooming/` | Done |
| Archie proposes epics and an epic map from a PRD | `src/grooming/propose.ts` | Done; proposals stay `proposed` and are shown through the role views |
| Only approved epics move on; per-product grooming isolation | `src/grooming/gate.ts`, `src/grooming/workspace.ts` | Done; uses the approval count; other teams cannot see a product's grooming |
| Install links per agent identity (Flow, Cody, Rev, Archie if enabled) | `src/github/identities.ts` | Done; `state` nonce issuing/verification is stubbed (random UUID, not stored) |
| Green check per identity per repo | `src/github/validate.ts` | Done against the `InstallationInspector` interface |
| Standalone adapter (app JWT client + `TokenBroker` probe) | `src/github/adapters/standalone.ts` | Wiring done; `AppClient` (JWT signing) is a stub interface for the adopter |
| Factory adapter (gatekeeper delegates) | `src/github/adapters/factory.ts` | Wiring done; `GatekeeperClient` supplied by the harness |
| Registration UI + JSON API | `src/ui/registration.html`, `src/server.ts` | Stub: no auth (deployment adds its sign-in), no setup-URL callback, in-memory registry |
| Approval counting (required role + current version) | `src/approval/` | Done; rule in `process/approval.md` |

Rules this package follows: no secrets in files or config (writes with secret-shaped values return `secret_rejected`),
no harness host names or ids, every tunable comes from config with code defaults.
