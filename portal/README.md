# portal/ (Product Portal skeleton)

Reference implementation of the Product Portal contract in `MLP.md`. Harness-neutral TypeScript, one runtime
dependency (`yaml`). Runs on Node 22.18+ with native type stripping; no build step needed to run or test.

```
npm install
npm test          # node --test
npm run typecheck # tsc --noEmit
node src/server.ts                          # UI + JSON API stub on :8787
# Sign in at /auth/login, then open /ui/setup for Flow's guided setup.
# After a product is registered, a team member opens /ui/products, pastes a PRD, and a session with Archie opens.
# The session shows the submitted PRD as readable formatted text. Archie then publishes draft epics and an epic map.
# Open /ui/products/<id>/drafts to read them.
# Admin settings: http://localhost:8787/ui/admin/settings
# Save stores the product and starts a Flow run. For a brand-new product that run creates the repo and board.
# GET /api/products/:id shows the repo, board, sdlc.yaml commit, Cody/Rev visibility, and Flow's progress.
# After Save, sign in as a team member and open /ui/products/<id>/maps to review maps and leave comments.
# Send those comments to Archie. A new epic map revision appears with a summary of what changed.
# Earlier revisions stay available at /ui/products/<id>/maps/<mapId>/revisions/<n>.
# A team member whose role holds decision authority can approve the current revision. Approval locks the map and hands it to Flow.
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
| Fleet admin settings (company name, cloud, new-product GitHub and board rules) | `src/admin/` | Done; names and rules only, never secrets |
| Registration UI + JSON API | `src/ui/registration.html`, `src/server.ts` | Stub: no auth (deployment adds its sign-in), no setup-URL callback, in-memory registry |
| Guided setup while signed in | `src/ui/setup.html`, `src/ui/flow-client.js`, `src/session.ts`, `src/setup/` | Flow's chat at `/ui/setup`; setup-context, scope check, repo check, new-product plan and Save require the session cookie. The page uses the approved setup mockup look: navy grid, checklist, chat window, and Flow mascot. The checklist lists the four questions the chat asks |
| Brand-new product onboarding: create repo, linked board, `sdlc.yaml` first commit, Cody/Rev visibility | `src/setup/new-product.ts` | Flow's run does this after Save. The portal does not create repos or boards |
| Save hands the product to Flow | `src/setup/flow-run.ts` | Save stores the product and starts a Flow run with the signed-in person's authorization. The product shows progress, result, or a plain failure |
| Admin settings and new-product plan | `src/ui/html.ts`, `/ui/admin/settings` | Admin saves settings and sees them; a missing setting is named on brand-new product setup. Save uses those saved settings |
| Approval counting (required role + current version) | `src/approval/` | Done; rule in `process/approval.md` |
| Team comments on interactive maps | `src/maps/` | Done; any team member can comment on an epic, slice, demo, or dependency. Comments stay anchored to that target |
| Archie publishes revised maps | `src/maps/revise.ts`, `src/maps/revisions.ts` | Done; sending comments to Archie publishes a new epic map revision with a change summary. Earlier revisions stay available. Maps stay proposed until an authorized approval |
| Authorized approval hands off to Flow | `src/approval/authority.ts`, `src/maps/lock.ts` | Done; only a roster member whose role holds decision authority can approve. Approval locks the stored revision the team agreed on and hands it to Flow. Review stays in the portal |
| Submit a PRD and open a session with Archie | `src/intake/`, `src/ui/intake.ts`, `src/ui/prd.ts` | A signed-in team member opens a registered product, pastes a PRD, and a session with Archie opens. The session shows the PRD as readable formatted text. Flow and Rev are not in that session |
| Archie drafts epics and the epic map | `src/intake/drafts.ts`, `src/intake/maps.ts` | After the PRD is submitted, Archie publishes draft epics and an epic map, stored with revision history. The map is rendered with the map design system |

Rules this package follows: no secrets in files or config (writes with secret-shaped values return `secret_rejected`),
no harness host names or ids, every tunable comes from config with code defaults.
