# Reuse audit: agentic-sdlc -> bcl-fleet

Audited read-only against `BeerCanLabs/agentic-sdlc` main `c021d23` (2026-12-06). Nothing in agentic-sdlc was changed.

Legend: **as-is** = copy with path changes only; **adapt** = keep logic, move factory/GitHub calls behind
`access/` or `harness/`; **rewrite** = keep the idea, write new code; **instance** = belongs in an instance repo, not here;
**drop** = not carried over.

| agentic-sdlc path | Layer | Verdict | Notes |
|---|---|---|---|
| `docs/PROCESS.md` | process | adapt | Source for workflow.md and quality-dial.md; strip factory routes, #ids and instance names |
| `docs/DEFINITION_OF_READY.md`, `DEFINITION_OF_DONE.md` | process | as-is | Merge into process/ DoR/DoD |
| `shared/rules/dor*.yaml`, `dod.yaml`, `approval-comment.md` | process | as-is | Machine-readable rules; good fit for external harnesses |
| `shared/rules/severity-rubric.md` | process | as-is | Shared by jurors and Rev |
| `docs/INTAKE.md`, `ONBOARDING.md` | process | adapt | Onboarding replaced by docs/onboarding.md (audience split) |
| `docs/FLEET.md`, `AGENTS.md` | process | adapt | Roles only; registration details are instance/harness |
| `docs/FLEET_CREDENTIALS.md` | access | adapt | Becomes access/ docs (IT audience) |
| `docs/ARCHITECTURE.md`, `ROADMAP.md`, `OPEN_QUESTIONS.md` | docs | adapt | Re-cut around the four layers |
| `docs/PRODUCT_PORTAL.md`, `shared/api/product-portal.openapi.yaml` | skills/portal contract | as-is + extend | Add tech lead, DoR signers, enabled agents, install/validate endpoints |
| `packages/product-portal/` | harness head | adapt | API and store logic reusable; auth binds to factory auth, move behind an interface |
| `shared/schemas/*.json` (finding, vote, round-report, story, plan, backlog-item, product, deploy-result, sdlc) | skills | as-is (vote, round-report: rewrite) | vote/round-report change with the Rev flip |
| `engine/factory-clients.mjs` | access/harness | adapt | `fence()` and diff formatting are as-is; `githubClient`/`modelClient` go behind TokenBroker and a model interface |
| `engine/tally.mjs`, `agents/juror/ballot.mjs` | skills/tally | rewrite | Vote-on-Rev's-findings model; see rev-flip.md |
| `engine/round-report.mjs` | skills/review | adapt | Report rendering survives; table changes to clusters |
| `engine/story.mjs`, `plan.mjs`, `backlog.mjs` | skills | as-is | Pure logic |
| `engine/product-state.mjs`, `global.mjs`, `global-store.mjs` | harness | adapt | Kill switch and product store via a harness interface |
| `engine/conductor-loop.mjs` | harness | adapt | Event dispatch maps to harness/contract.md |
| `engine/extension-points.mjs`, `modules.mjs` | harness | as-is | Clean plug-in seam |
| `engine/agent-names.mjs`, `fleet-ids.mjs` | process/instance | adapt | Fixed names are process; ids are instance |
| `engine/finops.mjs`, `skills/sdlc-finops` | modules/cost | adapted, post-MLP | FinOps engine and skill live in the optional cost module; core does not import them |
| `skills/sdlc-reviewer` | skills/review + tally | adapt (big) | See rev-flip.md; robust JSON parsing, re-ask, fallback and fail-closed logic survive |
| `skills/sdlc-merge` | skills | adapt | Gate checks survive; `tallied()` changes to the new verdict marker; GitHub via TokenBroker |
| `skills/sdlc-conductor` | skills (Flow) | adapt | Gate logic reusable; factory holds/wakes behind harness |
| `skills/sdlc-coder` | skills (Cody) | adapt | |
| `skills/sdlc-backlog-github` | skills/board-ops | adapt | Add one-phase-one-issue lifecycle; no view edits |
| `skills/sdlc-dor-checker` | skills | as-is | Checks against process/ rules |
| `skills/sdlc-story-breaker`, `sdlc-submit-plan`, `sdlc-triage` | skills (Archie/Flow) | adapt | |
| `skills/sdlc-onboard` | skills/portal | rewrite | v1 onboarding flow (docs/onboarding.md) |
| `skills/sdlc-ops` | skills/aws-deploy | adapt, post-MLP | Waits on the DRAFT decision |
| `skills/start-helper` | harness | adapt | Helper spawning is a harness capability |
| `agents/*` (Node cartridges, Dockerfiles) | harness (factory) | drop here | Factory-specific packaging; reference only |
| `scripts/setup-fleet.mjs`, `fleet-registration.mjs`, `rename-agents.mjs`, `cutover-state.mjs`, `fleet-entry.mjs` | harness (factory) | instance/harness | Factory registration tooling |
| `scripts/fleet-credentials.mjs` | access | adapt | Must follow secrets rule; no values on disk |
| `scripts/validate-schemas.mjs`, `pack-skill.mjs` | tooling | as-is | |
| `examples/*.sdlc.yaml`, `fleet-deploy.example.json`, `fleet/` | instance | instance | Examples stay as examples, no BCL values |
| `infra/codebuild-ci.yaml`, `buildspec.yml`, `Dockerfile` | tooling | adapt | CI for this repo |
| `tests/` | all | adapt | Port alongside each module; `no-polling`, `token-redirects`, `api-url-rule` tests are as-is guards |
