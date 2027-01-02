# portal/ (Product Portal skeleton)

Reference implementation of the Product Portal contract in `MLP.md`. Harness-neutral TypeScript, one runtime
dependency (`yaml`). Runs on Node 22.18+ with native type stripping; no build step needed to run or test.

```
npm install
npm test          # portal tests plus the two-pass round tests
npm run sandbox:round   # send-back round, clean round, failed-juror panel
npm run sandbox:epic    # epic readiness, send-back once, then pass to the team
npm run typecheck # tsc --noEmit
node src/server.ts                          # UI + JSON API stub on :8787
ADDON_BASE_PATH=/fleet node src/server.ts   # same, served under /fleet as the factory add-on service does
# Quality settings UI: http://localhost:8787/settings
FLEET_MODULES=cost node src/server.ts       # same, with the optional cost module listed (FinOps included)
# Brand-new product: POST /api/setup/new-product/confirm then GET /api/products/:id
# Sign in at /auth/login, then open /ui/setup for Flo's guided setup: fleet setup for a fleet admin,
# product onboarding (/ui/setup/product) for everyone else.
# After a product is registered, a team member opens /ui/products, pastes a PRD or chooses a file, and a session with Archie opens.
# The session shows the submitted PRD as readable formatted text. Archie then publishes draft epics and an epic map.
# Open /ui/products/<id>/drafts to read them.
# Admin settings: http://localhost:8787/ui/admin/settings
# Save stores the product and starts a Flo run. For a brand-new product that run creates the repo and board.
# GET /api/products/:id shows the repo, board, sdlc.yaml commit, Cody/Rev visibility, and Flo's progress.
# After Save, sign in as a team member and open /ui/products/<id>/maps to review maps and leave comments.
# Send those comments to Archie. A new epic map revision appears with a summary of what changed.
# Earlier revisions stay available at /ui/products/<id>/maps/<mapId>/revisions/<n>.
# A team member whose role holds decision authority can approve the current revision. Approval locks the map. Then that team member tells Flo to go.
node src/dor/cli.ts ../process/templates/examples/story.example.md   # DoR check
node src/grooming/cli.ts view ../process/templates/examples/story.example.md --role design
node src/uxgroom/cli.ts groom ../process/templates/examples/story-new-screen.example.md --ux-designer
node src/qa-load/cli.ts suite --url http://127.0.0.1:PORT/health --allow-host 127.0.0.1
npm run qa-gate -- ../harness/schemas/examples/qa-result.pass.json   # Flo gate on a qa-result
node src/workonline/cli.ts check-docs                               # work-online rules in process docs
node src/workonline/cli.ts check test/fixtures/workonline-run.json  # board, resume, push gate
node src/setup/cli.ts --org acme --company Acme --out-dir /tmp/fleet-setup   # DRAFT setup step: asks for the drafting table
node src/uxdesigner/cli.ts demo             # Flo wakes the UX Designer; it loads its skill and replies
node src/uxoptional/cli.ts demo             # Fleet without UX Designer unchanged
node src/grooming/cli.ts propose ../process/templates/examples/prd.example.md --role product
node src/grooming/cli.ts breakdown --product widget-shop --epic 1 --data .portal-data   # refused until approved
node src/quality/cli.ts --product widget-shop --team team.yaml story.md  # quality loop Ready check
```

As a factory add-on service the Portal runs from its image (`docker build -f portal/Dockerfile -t bcl-fleet-portal .`
from the repo root) at `/fleet` on the factory's address, with its data in `ADDON_DATA_DIR` and a health check at
`/fleet/healthz`. See [../docs/portal-sign-in.md](../docs/portal-sign-in.md), "The Portal as a factory add-on service".

| Area | File | Status |
|---|---|---|
| Per-product config: schema, defaults, validation, clamp | `src/config/schema.ts` | Done; must match `process/tunables.md` |
| Pin check, Flo routing, and merge on pin-check approval | `src/review/pin.ts` | Done; must match `process/pin-pull-requests.md` |
| QA result check and Flo gate (`qa-result` → review or send-back) | `src/qa/` | Done; `POST /api/qa/gate` and `npm run qa-gate` |
| Review loop: owner questions, contradicting rounds, blocked-story wake | `src/review/loop.ts` | Done; matches `process/review-loop.md` |
| Config store (versioned) + resolver with last-resolved fallback | `src/config/store.ts` | In-memory and JSON-file stores done; a database store is the deployment's job |
| Review round reads juror count, juror model tier and retry loop count, and records the settings version | `src/config/review-round.ts` | Done |
| Quality settings UI (per product) | `src/ui/quality-settings.html` | Done; served at `/settings` to a signed-in person |
| Secret-shape rejection on every write | `src/secrets/detect.ts` | Done (pattern list; extend per adopter) |
| Product registration model + registry (`ProductRegistry` from `access/interface.ts`) | `src/registry/product.ts` | In-memory and JSON-file registries. The running portal uses the JSON-file registry (`products.json` under `PORTAL_DATA_DIR`), so registered products survive a restart. Cost center and biller appear only when the cost module is listed |
| Ad hoc small-work triage: record the product that owns the request's repo, Archie's size check, then Flo's start check | `src/triage/` | In-memory; fallback product when the repo is unclaimed; a request too big for one story is sent to grooming; the start check runs before work starts and a refusal is recorded on the request |
| DoR checker (schema, observable criteria, signers per config) | `src/dor/` | Done; checks layer tags and front-end Ready/Done checks |
| Grooming role views and explicit-instruction approval posting | `src/grooming/` | Done; counting approvals is the approve slice |
| UX grooming (new-screen classify, UX criteria, mockup request) | `src/uxgroom/` | Done; runs only when `fleet.uxDesigner` is set |
| Work-online checker (board column vs real state, resume from GitHub, stop if nowhere to push) | `src/workonline/` | Done |
| Archie proposes epics and an epic map from a PRD | `src/grooming/propose.ts` | Done; proposals stay `proposed` and are shown through the role views |
| Install links per agent identity (Flo, Archie, Cody, Rev, Tessa and Thanos, and the UX Designer only if `fleet.uxDesigner` is set) | `src/github/identities.ts` | Done; `state` nonce issuing/verification is stubbed (random UUID, not stored) |
| Quality loop Ready check (each story against the product's own DoR; signatures use the approval count) | `src/quality/` | Done; `POST /api/products/:id/ready` reads the map approval, Rev's review and the signatures from the portal's own records |
| Who may use each address, and agent service credentials | `src/access-policy.ts`, `src/agent-credential.ts` | Done; every address is closed unless the table opens it ([../docs/portal-sign-in.md](../docs/portal-sign-in.md), "Who may use each address") |
| Only approved epics move on; per-product grooming isolation | `src/grooming/gate.ts`, `src/grooming/workspace.ts` | Done; uses the approval count; other teams cannot see a product's grooming |
| Green check per identity per repo | `src/github/validate.ts` | Done against the `InstallationInspector` interface |
| Standalone adapter (app JWT client + `TokenBroker` probe) | `src/github/adapters/standalone.ts` | Wiring done; `AppClient` (JWT signing) is a stub interface for the adopter |
| Factory adapter (gatekeeper delegates) | `src/github/adapters/factory.ts` | Wiring done; `GatekeeperClient` supplied by the harness |
| Registration UI + JSON API | `src/ui/registration.html`, `src/server.ts` | Registration records the signed-in person. No setup-URL callback, in-memory registry. `GET /api/repos/{owner}/{name}` returns that repo's product and resolved config |
| Quality settings + review-round API | `src/ui/quality-settings.html`, `src/server.ts` | `PUT /api/products/:id/config` saves juror count, juror model tier and retry loop count; `POST /api/products/:id/review-rounds` starts a round that uses those values and records `config_version` |
| Which stories may start: independent ones side by side up to `stories.max_parallel`, dependent ones after what they need | `src/stories/` | Done; Flo asks through the `stories` skill. Kept in `stories.json` in the data folder. Several runs of Cody at once need a factory that allows them |
| Tessa smoke, load and performance checks | `src/qa-load/` | Runs against a preview URL; posts p95 and error rate against thresholds |
| Phase and round budgets | `src/stories/budget.ts`, `src/stories/run-costs.ts` | Done. `POST /api/runs/finish` records what each run cost in `run-costs.json`, with the cost module on or off. A spent phase budget starts no story; a story in progress stops after its current review round. The spend is only as complete as the costs reported |
| Finished-run charges to a product cost center (cost module on) | `../modules/cost/` | `POST /api/runs/finish` charges when `modules` lists `cost`; `GET /api/cost-centers/:id/charges` reads the charges. Charges, billing and estimates survive a restart. `GET /api/products/:id/estimates/compare?phase=<number>` compares a phase's estimate with its recorded cost |
| Single-repo fleet paths, bounded recovery, GitHub-call budget | `src/fleet/` | Reference paths for story start, review round, and recovery-scan; budget in `docs/scale.md` |
| UX verdict planner, checklist and comment | `src/ux/` | Reference implementation of `process/ux-verdict.md` |
| Brand-new product confirm: create repo, linked board, `sdlc.yaml` first commit, Cody/Rev visibility | `src/setup/new-product.ts` | Done for this slice |
| Guided setup while signed in | `src/ui/setup.html`, `src/ui/flow-client.js`, `src/session.ts`, `src/setup/` | Flo's chat on two screens: fleet setup at `/ui/setup` for the fleet admin, and at `/ui/setup/product` one page with one form where a product team makes their product (`src/ui/new-product.ts`). A person who is not a fleet admin is sent from `/ui/setup` to product onboarding. Setup-context, scope check, repo check, new-product plan and creating a product require the session cookie. On fleet setup, the fleet admin creates each fleet agent's GitHub App from the factory's manifest and installs it; the key goes straight to the factory's Keymaster (`src/setup/github-app-create.ts`). See [`docs/guided-setup.md`](../docs/guided-setup.md), "Fleet setup and product onboarding are separate screens" and "Guided setup creates each fleet agent's GitHub App" |
| Real sign-in through the Agent Factory | `src/factory-signin.ts`, `src/server.ts`, `src/ui/login.html` | `/auth/login` offers **Sign in with the Agent Factory**. The portal is an OAuth client of the factory (authorization code + PKCE), asks `GET /api/v1/whoami` who signed in, and creates a session only for that verified `actor`. A typed name creates no session unless the development stub is on. Pages show who is signed in and a **Sign out** button. See [`docs/portal-sign-in.md`](../docs/portal-sign-in.md) |
| Fleet admin settings (company name, cloud, new-product GitHub and board rules) | `src/admin/` | Done; names and rules only, never secrets |
| Admin settings and new-product plan pages | `src/ui/html.ts`, `/ui/admin/settings`, `/ui/setup/product` | Admin saves settings and sees them; a missing setting is named on brand-new product onboarding |
| Submit a PRD and open a session with Archie | `src/intake/`, `src/ui/intake.ts`, `src/ui/prd.ts` | A signed-in team member opens a registered product, pastes a PRD or chooses a file (.docx, .pptx, .pdf, .md or .txt), and a session with Archie opens. The session shows the PRD as readable formatted text. Flo and Rev are not in that session |
| Archie drafts epics and the epic map | `src/intake/drafts.ts`, `src/intake/maps.ts` | After the PRD is submitted, Archie publishes draft epics and an epic map, stored with revision history. The map page is the one the intent map skill draws ([docs/archie-intent-map.md](../docs/archie-intent-map.md), section 11). Team comments, revised maps, and approval are later slices |
| UX Designer live wake (Flo wakes the agent; it loads its skill and replies; no merge or deploy) | `src/uxdesigner/` | Done for the live-agent demo; model stays unset until chosen |
| UX Designer optionality check (fleet without the role grooms and reviews a UI story as today) | `src/uxoptional/` | Done for the merge demo; model and verdict policy stay unset |
| Billing approval, activation, start check, team cost approval | `src/cost/billing.ts` | With `cost` listed: `POST /api/products/:id/billing/approve`, `POST .../activate`, `POST /api/runs/start`, `POST .../costs/:runId/approve`. Activation and start require approved billing on the product cost center. Module off skips those checks. Estimates are a later slice. |
| Finley estimates from live factory models and catalog prices | `src/cost/estimates.ts`, `src/cost/factory.ts` | `POST /api/products/:id/estimates` asks Finley. Role models come from each agent's live factory configuration; prices come from the factory model list; the estimate names those sources. A missing price fails and names the model. Tests inject a factory double. |
| Brand-new product onboarding: create repo, linked board, `sdlc.yaml` first commit, Cody/Rev visibility | `src/setup/new-product.ts` | Flo's run does this after Save. The portal does not create repos or boards |
| Save hands the product to Flo | `src/setup/flow-run.ts` | Save stores the product and starts a Flo run with the signed-in person's authorization. The product shows progress, result, or a plain failure |
| Admin settings and new-product plan | `src/ui/html.ts`, `/ui/admin/settings` | Admin saves settings and sees them; a missing setting is named on brand-new product setup. Save uses those saved settings |
| Approval counting (required role + current version + the exact content approved) | `src/approval/` | Done; rule in `process/approval.md` |
| Team comments on interactive maps | `src/maps/` | Done; any team member can comment on an epic, slice, demo, or dependency. Comments stay anchored to that target |
| Archie publishes revised maps | `src/maps/revise.ts`, `src/maps/revisions.ts` | Done; sending comments to Archie publishes a new epic map revision with a change summary. Earlier revisions stay available. Maps stay proposed until an authorized approval |
| Authorized approval hands off to Flo | `src/approval/authority.ts`, `src/maps/lock.ts` | Done; only a roster member whose role holds decision authority can approve. Approval locks the stored revision the team agreed on. Then a team member whose role holds decision authority tells Flo to go. Review stays in the portal |
| Submit a PRD and open a session with Archie | `src/intake/`, `src/ui/intake.ts`, `src/ui/prd.ts` | A signed-in team member opens a registered product, pastes a PRD or chooses a file (.docx, .pptx, .pdf, .md or .txt), and a session with Archie opens. The session shows the PRD as readable formatted text. Flo and Rev are not in that session |
| Archie drafts epics and the epic map | `src/intake/drafts.ts`, `src/intake/maps.ts` | After the PRD is submitted, Archie publishes draft epics and an epic map, stored with revision history. The map page is the one the intent map skill draws ([docs/archie-intent-map.md](../docs/archie-intent-map.md), section 11) |

Rules this package follows: no secrets in files or config (writes with secret-shaped values return `secret_rejected`),
no harness host names or ids, every tunable comes from config with code defaults.

## Registered products survive a restart

The running portal keeps registered products on disk, in `products.json` under the portal data folder
(`PORTAL_DATA_DIR`, default `.portal-data`), the same folder that keeps drafts, Archie runs and sessions, map
revisions, locks, comments, fleet admin settings (`fleet-settings.json`), known people, each product's grooming
record (`grooming/<product>.json`), the grooming items and approvals recorded on them (`approvals.json`), deploy freezes, small-work requests and review rounds.

- Every change to a registered product is written to `products.json`: registering a product, and later changes to its
  team, the repo Flo claims for a brand-new product, the new-product setup record (board, first `sdlc.yaml` commit,
  Cody and Rev visibility) and Flo's run. The write goes to a temporary file that replaces `products.json` in one
  step, so a crash during a write leaves the previous file whole.
- When the portal starts, it loads `products.json` again, so a product registered before a restart is listed and its
  product page, drafts, Archie sessions and kept maps open as before.
- If `products.json` does not exist, the portal starts with no registered products. If it exists but cannot be read,
  is not valid JSON, does not hold a list of products, holds an entry that is not a product record, lists a product id
  twice, has two products claiming the same repo, lists a repo twice in one product, holds a team that is not a
  valid team, or holds something that looks like a secret, the portal does not
  start: it prints a plain message naming the file and the problem and exits with status 1, rather than starting empty
  or with products the registry would never have written. The file is left unchanged. Fix or restore the file and
  start the portal again.
- A change to a registered product counts only when it is written to `products.json`. If the write fails (for example
  the data folder cannot be written), the change is undone in memory and the request fails, so what the portal shows
  and what the file holds stay the same, including after a restart.
- The registry refuses secrets on every write, and `products.json` holds only product records.

What a restart still loses: sign-in sessions are kept in memory, so everyone is signed out and signs in again. Sessions
hold the signed-in person's factory authorization, which is never written to disk. Fleet settings saved in guided setup
are kept in `fleet-settings.json` and survive a restart.

How files are written: every file in the data folder is replaced in one step, through a temporary file next to it that is
on the disk first, so a portal that is killed in the middle of a write leaves the old content or the new content, never a part of it
(`src/data-folder-write.ts`; test: `test/kill-during-write.test.ts`). Each product's draft revisions are in
`drafts/<product id>/drafts.json` (`src/product-drafts.ts`). A `drafts.json` from an earlier portal is still read, for products that have no file of their
own yet, and is never written again; an earlier portal started on the folder after that does not see newer drafts.

## Speed with many products

`node scripts/bench.ts` seeds 1, 50 and 500 products in use into a temporary data folder, starts the portal on it and
times the main addresses. Milliseconds, p50 / p95 of 60 requests one after another (1 and 500 products: the average of
two runs), with 1, 50 and 500 products, on the same machine on
December 27, 2026, before and after the two slowest costs were fixed:

| Address | 1 before | 1 after | 50 before | 50 after | 500 before | 500 after |
|---|---|---|---|---|---|---|
| `GET /healthz` | 0.7 / 1.2 | 0.6 / 1.5 | 0.6 / 1.1 | 0.6 / 1.5 | 0.6 / 1.0 | 0.6 / 0.9 |
| `GET /ui/products` | 1.0 / 1.6 | 1.0 / 1.5 | 1.3 / 2.5 | 1.3 / 1.9 | 3.2 / 3.9 | 3.1 / 3.8 |
| `GET /api/products` | 0.9 / 1.3 | 0.9 / 1.5 | 1.2 / 1.7 | 1.3 / 2.1 | 3.6 / 4.3 | 3.5 / 3.9 |
| `GET /portal-api/guided-setup` | 1.4 / 1.8 | 1.2 / 1.6 | 1.5 / 2.0 | 1.5 / 2.3 | 3.7 / 4.6 | 3.4 / 4.1 |
| `GET /api/repos/:owner/:repo` | 0.8 / 1.2 | 0.9 / 1.3 | 1.1 / 1.8 | 0.9 / 1.6 | 0.8 / 1.3 | 0.8 / 1.3 |
| `GET /ui/products/:id` | 1.0 / 1.3 | 0.9 / 1.2 | 0.9 / 1.4 | 0.9 / 1.7 | 0.7 / 1.0 | 0.6 / 0.8 |
| `GET /ui/products/:id/maps/epic-1` | 1.7 / 2.7 | 1.7 / 2.2 | 1.7 / 2.2 | 1.8 / 2.4 | 1.8 / 2.2 | 1.8 / 2.4 |
| `GET /api/.../maps/epic-1/comments` | 1.4 / 1.9 | 1.3 / 1.9 | 1.4 / 2.0 | 1.4 / 2.0 | 1.4 / 1.9 | 1.3 / 1.8 |
| `GET /api/.../items/epic-1/approvals` | 1.0 / 1.4 | 1.0 / 1.5 | 5.4 / 8.7 | 3.8 / 7.2 | 45.3 / 48.8 | 7.6 / 9.4 |
| `GET /api/small-work` | 0.8 / 1.3 | 0.8 / 1.7 | 1.5 / 1.9 | 1.5 / 2.9 | 5.8 / 8.1 | 5.8 / 7.7 |
| `POST /api/small-work` | 1.5 / 2.4 | 1.6 / 1.9 | 1.8 / 2.4 | 1.8 / 2.5 | 4.6 / 5.9 | 4.5 / 5.7 |
| `POST /api/.../items/epic-1/approvals` | 1.8 / 2.4 | 1.9 / 2.2 | 2.8 / 3.5 | 2.2 / 2.7 | 39.5 / 42.5 | 6.3 / 7.9 |
| `PUT /api/.../team` | 1.8 / 2.4 | 1.9 / 2.5 | 2.7 / 3.4 | 2.7 / 3.5 | 9.5 / 10.8 | 9.1 / 10.5 |
| `POST /api/.../maps/epic-1/comments` | 1.9 / 2.5 | 2.1 / 3.0 | 1.6 / 2.4 | 1.8 / 2.1 | 1.7 / 2.1 | 1.7 / 2.1 |
| `POST /portal-api/products/:id/prd` | 10.4 / 13.4 | 11.1 / 13.6 | 16.4 / 18.3 | 11.2 / 12.5 | 74.2 / 86.2 | 24.5 / 26.4 |

- **Recorded approvals.** Reading a product's grooming for the first time wrote the whole `approvals.json` again even when
  nothing had changed, and each write went over every item once per product. A read now writes nothing, and a write goes
  over the items once.
- **Drafts.** Each submitted PRD wrote every product's drafts again (15.7 MB with 500 products), and no other request was
  answered meanwhile. A product's drafts now have their own file.

Waiting for each write to be on the disk, added after these numbers, costs up to 4 ms more for a change (a submitted PRD
with 500 products: 28.1 / 29.4).

### December 28, 2026: reads, setup pages and compressed data

The same measurement, the average of two runs, before and after. The last four rows ask a stand-in factory that takes 300 ms for
each answer (`--factory-delay`), six times each; `--server` times an earlier version of the portal on the same data.

| Address | 1 before | 1 after | 50 before | 50 after | 500 before | 500 after |
|---|---|---|---|---|---|---|
| `GET /healthz` | 0.6 / 1.1 | 0.6 / 1.5 | 0.4 / 0.8 | 0.5 / 0.9 | 0.3 / 1.5 | 0.3 / 0.6 |
| `GET /ui/products` | 1.2 / 2.0 | 1.2 / 2.2 | 1.4 / 2.5 | 1.4 / 2.9 | 3.2 / 5.4 | 3.2 / 5.2 |
| `GET /api/products` | 0.8 / 1.1 | 0.8 / 0.9 | 0.9 / 1.2 | 1.2 / 1.8 | 2.9 / 6.2 | 3.5 / 5.5 |
| `GET /portal-api/guided-setup` | 1.1 / 1.7 | 1.2 / 1.8 | 1.1 / 1.8 | 1.5 / 2.0 | 2.8 / 4.2 | 3.1 / 4.1 |
| `GET /api/repos/:owner/:repo` | 0.9 / 1.1 | 0.9 / 1.2 | 0.6 / 1.0 | 1.0 / 2.1 | 0.5 / 2.3 | 0.9 / 2.1 |
| `GET /ui/products/:id` | 1.1 / 1.9 | 1.1 / 1.6 | 0.9 / 1.4 | 1.0 / 1.6 | 0.9 / 2.9 | 0.9 / 1.8 |
| `GET /ui/products/:id/maps/epic-1` | 2.2 / 3.0 | 2.2 / 2.5 | 2.5 / 3.8 | 2.2 / 3.5 | 2.4 / 3.2 | 2.0 / 2.2 |
| `GET /api/.../maps/epic-1/comments` | 1.1 / 1.5 | 1.1 / 1.5 | 0.9 / 1.6 | 1.2 / 2.0 | 0.9 / 1.5 | 1.0 / 2.2 |
| `GET /api/.../items/epic-1/approvals` | 0.8 / 1.1 | 0.8 / 1.1 | 3.2 / 5.0 | 3.2 / 4.9 | 6.2 / 8.2 | 3.0 / 4.6 |
| `GET /api/small-work` | 0.7 / 1.0 | 0.8 / 1.1 | 1.1 / 1.4 | 1.6 / 2.9 | 4.8 / 7.2 | 7.1 / 9.2 |
| `POST /api/small-work` | 1.5 / 2.0 | 1.4 / 1.8 | 1.4 / 1.9 | 1.6 / 2.2 | 3.9 / 5.8 | 4.2 / 5.7 |
| `POST /api/.../items/epic-1/approvals` | 1.8 / 2.5 | 1.6 / 2.2 | 1.8 / 2.5 | 2.1 / 3.0 | 5.5 / 7.1 | 5.7 / 7.1 |
| `PUT /api/.../team` | 1.7 / 2.2 | 1.6 / 2.3 | 2.2 / 2.8 | 2.3 / 3.1 | 8.4 / 9.8 | 8.3 / 9.8 |
| `POST /api/.../maps/epic-1/comments` | 1.9 / 2.6 | 1.9 / 2.4 | 1.6 / 2.2 | 2.2 / 2.8 | 1.7 / 3.7 | 2.3 / 3.0 |
| `POST /portal-api/products/:id/prd` | 11.0 / 14.2 | 11.8 / 15.7 | 11.1 / 12.6 | 12.4 / 14.8 | 26.0 / 29.9 | 27.2 / 30.9 |
| `GET /portal-api/guided-setup (fleet admin), slow factory` | 610.1 / 919.6 | 3.0 / 922.0 | 609.2 / 923.0 | 3.2 / 924.5 | 612.6 / 927.3 | 5.5 / 927.9 |
| `GET /portal-api/github-org-access, slow factory` | 607.0 / 607.8 | 1.1 / 1.8 | 606.9 / 607.8 | 1.1 / 2.2 | 606.5 / 607.7 | 1.0 / 1.6 |
| `GET /portal-api/fleet-budget, slow factory` | 606.7 / 608.6 | 1.1 / 305.1 | 607.2 / 608.1 | 1.1 / 305.5 | 608.2 / 608.8 | 1.5 / 305.6 |
| `GET /ui/products/:id (Flo working), slow factory` | 304.1 / 309.9 | 304.6 / 305.6 | 306.8 / 309.0 | 304.2 / 305.0 | 316.9 / 326.4 | 304.6 / 307.4 |

- **Recorded approvals.** Each read went through the whole `approvals.json`. A read now looks only at whether the file is
  still the one the portal knows, and reads it again only after another process, such as the command-line tool, changed it.
- **Setup pages.** An answer from the factory is used again for 10 seconds by the same sign-in, so the first page takes as
  long as before and the ones after it do not. A page never waits longer than 8 seconds in all
  ([guided-setup.md](../docs/guided-setup.md), "Setup pages answer within one time limit").
- **Page views write no file**, except for a run that ended, once ([flow-handoff.md](../docs/flow-handoff.md), section 7).
- **Compressed data.** JSON answers of 1,400 bytes or more are compressed when the browser accepts it. On one machine that
  costs a little time and saves none, so the largest lists are not faster in this table; over a network they are a small
  part of their size.

What still grows with the number of products: changes to `products.json` and `archie-sessions.json`
write the whole file, and the lists read every product. At 500 products each stays under 30 ms.

## Running it

- **Health and readiness.** `/healthz` says the portal is up. `/readyz` answers 503 while the portal is stopping or cannot
  write its data folder. Neither needs a sign-in.
- **Stopping.** On SIGTERM the portal refuses new connections, finishes the requests in progress and exits, after ten
  seconds at the latest.
- **Logs.** One line of JSON on standard error for each request (address pattern, status, milliseconds) and each server
  error (name, code and places in the code). A line never holds a request's content, a query, an id, a person or an error's
  message. The `X-Request-Id` header of an answer is the `id` in the log.
- **The approvals lock.** `approvals.json.lock` names the process id, host and start of the process that holds it. One left
  by a stopped process is removed at once on the same host, and after 30 seconds when it is from another host.

## Request limits

The portal answers every request on one thread, so it bounds the work one request can cause:

| Limit | Value |
|---|---|
| Request body | 512 KB, nested at most 64 levels |
| PRD as a file (`src/intake/prd-file.ts`) | 10 MB, only for the PRD's two addresses and only after access is checked. A program of its own reads it, without the portal's settings: 20 s, 512 MB of memory, two at a time and ten waiting, one for each person. The time counts for fair use. An Office file may hold 5,000 files and 200 MB unpacked; a PDF 1,000 pages |
| Small-work title and body | 200 and 8,000 characters, checked before the text is scanned for secret shapes |
| One YAML document (story, epic, epic map or PRD header) | 128 KB, 5,000 keys and list items, 40 levels, 300 ms of parsing; a source that could nest over 200 levels is refused before it is parsed |
| One Ready check (`POST /api/products/:id/ready`) | 100 stories, 500 ms of parsing in all |
| Waiting for the grooming command-line tool to finish writing approvals | 3 s, while other requests are answered |
| Asking the factory whether someone is a fleet admin | 2.5 s, then not an admin; asked only where it matters |

A request over a limit gets a 4xx answer that names the limit, or, in a Ready check, a story that is not ready for that
reason. Code: `src/limited-yaml.ts`, `src/secrets/detect.ts` and `src/server.ts`; test: `test/hostile-input.test.ts`.
