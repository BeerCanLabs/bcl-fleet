# Onboarding (v1)

Docs are split by audience. **Product teams never see the IT docs.**

| Audience | Docs | Covers |
|---|---|---|
| IT / deploying team | [`it/`](it/) | Creating one GitHub App per agent identity, the secrets manager, the harness, the portal deployment |
| Product teams (PM, tech lead) | [`product-teams/`](product-teams/) | Registering a product, recording the repo, approving the install, reading the green checks |

## v1 flow

1. **IT sets up the fleet once.** One command installs the fleet on the existing factory ([it/install.md](it/install.md)).
   The seven agents are Flow (Fleet Scrum Master), Archie (Fleet Architect), Cody (Fleet Software Engineer),
   Rev (Fleet Code Reviewer), Tessa (Fleet QA Engineer), Thanos (Fleet CloudOps), and Finley (Fleet FinOps).
   One GitHub App per agent identity (Flow, Cody, Rev, and Archie if enabled), private keys in the secrets manager,
   portal deployed. (IT docs only.)
2. **PM registers the product** in the portal and names the **tech lead**. The PM does not need to know the repos.
3. **Tech lead signs in**, sees the products they lead, and records the repo. **v1: one repo per product.**
   Multiple repos per product are deferred.
4. **Portal generates an install link** that opens GitHub's install flow for the fleet's agent apps on that repo.
   The repo owner (org owner or repo admin) approves. Separate apps mean **one install approval per app**; the portal
   shows one link and one status per app.
5. **Portal validates access** and shows a **green check per agent identity**. For each app it checks that the app's
   installation covers the repo, then mints a minimal scoped token (metadata read on that repo only) through
   `access/` and makes one read call. The portal never stores a secret or a token: validation runs through the
   access layer, which reads keys from the secrets manager in memory and discards the token.
6. **Later: Jira** uses the same pattern (register, link, owner approves, validate per identity, green checks).

## Portal states per identity

`not-installed` -> `install-pending` -> `installed` -> `validated` (green) | `failed: <reason>`


## Brand-new repo

A product needs a GitHub repository before the tech lead can record it in the portal (step 3). Two paths:

- **Path A (works now).** IT or the tech lead creates the repo outside the portal, then the tech lead links it in the portal as usual.
- **Path B (v1 gap, not built).** Archie creates the repo during onboarding. That needs org repo-create rights on Archie's GitHub App, and the portal flow to create then record the repo. Tracked as the repo-create onboarding gap.
