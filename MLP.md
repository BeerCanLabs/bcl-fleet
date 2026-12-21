# Minimum Lovable Product (MLP)

The smallest fleet a product owner would actually want to adopt.

## In scope

1. **Product Portal.** A product manager registers a product with the fleet:
   - product id, name, PM, tech lead, team;
   - the repo it claims (v1: one repo per product; a repo belongs to exactly one product), recorded by the tech lead;
   - **DoR signers**: who may sign a story Ready, by role (for example PO signs scope, tech lead signs approach);
   - which DoR template the product uses;
   - whether it turns on the optional UX Designer (`fleet.uxDesigner`).
   Registration is what grants the fleet access: `access/` mints tokens only for repos a registered product claims.
2. **DoR templates.** Story, epic, epic-map and phase templates in `process/templates/` with the required fields and who signs each.
3. **Agents.**
   - **The six fleet agents (all required):** Flow (conductor / Scrum Master), Archie (architect: spikes, grooming, deploy gates), Cody (coder), Rev (reviewer + jury), Tessa (QA), and Thanos (ops).
   - **Optional:** UX Designer (`fleet.uxDesigner`, off unless configured: UX criteria, mockups, UX verdicts; never merges, deploys, or makes product decisions).
   - Finley (treasury) is factory house staff for budget governance, not a fleet agent the fleet installs.
4. **GitHub access interface.** `access/token_for()` with a factory adapter and a standalone adapter.
5. **v1 onboarding flow** ([docs/onboarding.md](docs/onboarding.md)): IT docs separate from product-team docs; PM
   registers the product and names the tech lead; the tech lead records one repo; the portal links to GitHub's install
   flow (one approval per agent app); the portal validates each app's installation with a minimal scoped token and
   shows a green check per identity, storing no secret. Jira follows the same pattern later.

## Out of scope for MLP

- Automated deploy (Thanos). DRAFT is an optional installer add-on, see `skills/draft/` and `addons/draft/`.
- Cost accounting (Finley).
- Multiple repos per product (deferred past v1).
- Jira integration (same pattern as GitHub, later).
- Multi-org installs beyond one installation per org.
- Promotion from a lower environment to an upper environment. v1 deploys only to the product's single configured environment (default DevSpace), and only when `deploy.enabled` is true.

## Definition of done for the MLP

- A PM registers a product and names a tech lead; the tech lead records one repo; the repo owner approves each app; every identity shows a green check.
- The product names two DoR signers.
- A signed-Ready story is picked up by Flow, implemented by Cody, reviewed by Rev, and merged by Flow on green CI. If the product deploys, it is also deployed to the configured environment with a passing smoke check.
- The same run works on the factory harness and on one non-factory harness using only this repo's contracts.
- No secret appears in any file, comment, log or memory during the run (checked by the secrets scan).

## Portal contract

The existing contract `agentic-sdlc/shared/api/product-portal.openapi.yaml` is the starting point (register,
lookup by repo, read, edit, claim repo, history, onboarding results). MLP adds DoR signers and enabled agents to the
product record. The portal UI and storage are harness-specific (on BCL, a factory head); the contract is here.

Reference skeleton: [`portal/`](portal/) (registration model and UI stub, per-product config store with schema
validation and last-resolved fallback, DoR checker, install links and per-identity green checks behind factory and
standalone adapters). Every tunable it stores is listed in [`process/tunables.md`](process/tunables.md).
