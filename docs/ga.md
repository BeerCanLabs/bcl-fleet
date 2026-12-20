# BCL Fleet: GA intent

This page records what "GA" means for the BCL Fleet, in the words of Dale Sackrider on December 20, 2026.
It is the intent the code is built to match. Work on the fleet follows this order:

1. Update the documentation so it reflects the intent (this page).
2. Build the code so it matches the documentation.
3. Deploy the code and test it while it is running.
4. Fix the bugs and the missed expectations found in that testing.
5. Repeat until the fleet is fully GA (or the subscription runs out).

This page changes no code. Where today's code or open pull requests disagree with the intent, the
disagreement is written down here and left for later work to settle.

## What GA means

**GA means the fleet can be installed on a BCL Agent Factory that runs in either AWS or GCP.**

The **Product Portal** is the interface used to:

- set up and configure the fleet,
- register a product, and
- run work through the fleet for a product.

## Guided setup and configuration

The Product Portal needs guided setup and configuration that uses the robot chat-like interface that is
already built.

Early setup must be **deterministic**. The user is guided to configure what they can without needing an
LLM-backed agent, and the experience should still feel smart. In practice that means:

- The guide asks questions and offers **structured answers**: choices, buttons, lists and picks.
- It does not rely on free-form typed text that then has to be read and interpreted.

## What "setup" includes

Setup is complete when all of the following are true:

- **Fleet agents are running.** Flow, Archie, Cody, Rev, Tessa and Thanos are running in the factory and
  have access to LLMs.
- **Chuck Finley is available.** Chuck Finley comes from the factory house staff and handles budget
  governance. He is house staff of the factory, not a fleet agent that the fleet installs.
- **Each fleet agent has GitHub access** through a GitHub App specific to that agent, with the permission
  levels that are correct for that agent's job.
- **Thanos can create cloud infrastructure.** Thanos has cloud credentials and an identified environment
  where he can create cloud infrastructure. That environment could be per product registered in the
  factory. If Thanos cannot generate infrastructure, he cannot do his job.
- **Tessa can test.** Tessa has Playwright skills and whatever infrastructure is needed to set up and run
  testing. That includes browser-based UI tests, and integration tests against real builds that Thanos
  deploys to test environments through CI/CD tools.

### Open conflict: Finley

Open pull request [#67](https://github.com/BeerCanLabs/bcl-fleet/pull/67) (for issue
[#35](https://github.com/BeerCanLabs/bcl-fleet/issues/35)) treats Finley as one of seven fleet agents with
fixed names, "Finley (Fleet FinOps)", and registers that agent during install. Dale's December 20 wording,
recorded above, is that **Chuck Finley is factory house staff for budget governance**, and setup confirms he
is available. This page records Dale's wording. It does not change #67, #35 or any code.

## GA acceptance test

The fleet is GA when this test passes end to end:

1. Deploy the fleet on an agent factory.
2. Run through setup and configuration.
3. Register a product through the Product Portal.
4. Give a PRD to Archie. Archie turns it into an intent map using the intent map skill.
5. The owner approves the map and tells Flow to go, the same way a human would.
6. Flow uses Cody, Rev, Thanos and Tessa to build and deploy the product.

**The test product must be a database-backed website that the user can use.**

## Working rules for reaching GA

Dale set these rules on the morning of December 20, 2026. They apply until he says otherwise.

- **Do not use the factory agents until further notice.** Build work and reviews, including pull request
  reviews, are done with fresh subagents. The fleet's expectation that a pull request is reviewed by a
  different vendor is ignored for now.
- **All fleet tickets belong only in `BeerCanLabs/bcl-fleet`**, not scattered across older repos.
- **Repeat the cycle**: update the docs, build the code, deploy and test, fix, and repeat until GA.

## Current state

Checked read-only against `BeerCanLabs/bcl-fleet` on December 20, 2026, at about 8:15 AM MST.

**On `main`** (latest commit `3de285a`, merged December 19):

- `main` is a scaffold: docs, contracts and interface stubs. There is no installer directory.
- The Product Portal has a product registration page (`portal/src/ui/registration.html`).
- Thanos appears only as a role marked "later" (`process/roles.md`, `MLP.md`). The only deploy skill is
  `skills/aws-deploy`, which deploys a merged commit to an AWS target the adopter has already declared.
  Nothing creates cloud infrastructure.
- GCP appears only as an example secrets manager in `access/README.md` and as an example in the epic map
  docs. There is no GCP install path.
- Finley appears as the Treasurer role ("later") and in the optional cost module. Nothing checks that
  Chuck Finley is available as house staff.

**In open pull requests:**

- The overnight build is in 48 open pull requests, numbered #44 to #98 (not every number in that range is a
  pull request). None of them is merged. The older pull requests #2 and #6 are also still open.
- Fleet installers exist only in open pull requests: #57 (`installer/`, for an existing factory through the
  factory API) and #67 (`fleet/`, one-command install). The #57 fleet definition lists Flow, Cody, Rev and
  Archie. #87 adds a path to install Tessa. Neither installer mentions GCP.
- Guided setup exists only in open pull requests (#63, then #84 and #88). It is Flow's chat at
  `/ui/setup`, described in its code as "Fixed questions, no model", and it covers **product** setup:
  project type, product name and purpose, repo, tech lead and product manager. Some answers are buttons,
  but the chat keeps a "Type your answer here..." box, and the product name, purpose, repo, tech lead and
  product manager are typed. A typed answer to the first question is matched by keywords. Fleet
  configuration by an admin is a separate form page (`/ui/admin/settings`, #64), not the chat.
- Tessa's Playwright browser checks exist in open pull requests #51 and #87, run against a preview URL.
  Nothing ties those tests to environments that Thanos creates.
- The admin settings in #64 record a cloud target, region and environment as names. The IT docs in those
  pull requests say "Cloud provisioning is out of scope."

**Not covered anywhere yet:** no code on `main`, no open pull request, and no issue in `bcl-fleet` covers
Thanos creating cloud infrastructure, installing the fleet on GCP, checking that Chuck Finley is available
from the factory house staff, or the end-to-end GA acceptance test above.
