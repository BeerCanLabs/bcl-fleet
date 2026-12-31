# bcl-fleet

The BeerCanLabs SDLC fleet, split into four swappable layers so the same fleet can run on the BCL Agent Factory
or on any other harness (Claude Desktop, a CI runner, another company's agent platform) without dragging the
factory along.

> Status: scaffold plus the Product Portal and the factory fleet installer. No secrets, no credentials.

**GA intent:** what "GA" means for the fleet, the GA acceptance test, and where the fleet stands today are in
[`docs/ga.md`](docs/ga.md).

**Are you an AI?** [`AGENTS.md`](AGENTS.md) says how to sign in for your person, see what is left, and do it.

## What the fleet is for

The aim of the fleet is to make sure that what gets built matches the intent. The fleet doesn't hold work back
from reaching a runtime environment.

- **Merge.** The fleet merges on its own gate: green CI and a clean review on the current head.
- **Deploy.** When a product deploys, the fleet deploys only to the product's first runtime environment. It does
  not deploy on to production.
- **No human gate from the fleet.** The fleet never pauses a merge or a deploy to wait for human approval. A
  deploy to the first runtime environment can be undone, and a company that wants a person to approve the next
  step puts that gate in its own CD pipeline.
- **The company's responsibility.** Whether to have that gate, and how work moves beyond the first runtime
  environment, is the adopting company's decision, not the fleet's. Companies make it through their branch
  protection and their runtime CD pipelines, and they must be intentional about both.

## Product vs instance

| Thing | What it is | Where it lives |
|---|---|---|
| **The fleet product** | Roles, process, skill contracts, access interface, harness contract | **this repo** |
| **The BCL fleet instance** | BCL's running deployment: board, agent ids, model picks, GitHub Apps, repo list | `BeerCanLabs/submind-aws` `config/sdlc-fleet/` |
| **The Agent Factory** | One harness that runs the fleet (the reference implementation) | `BeerCanLabs/agent-factory` |
| **Other adopters** (another company) | Their own instance on their own harness, secrets and board | **their** repos, never BeerCanLabs |

Same pattern as `agent-factory` (platform) vs `submind-aws` (BCL's deployment of it). Nothing in this repo may name
`dalesackrider.com`, `factory-prod`, a BCL AWS account, a BCL board number, or any adopter's systems.
Instance facts go in the instance repo.

## The four layers

```
 process/   who does what, when            (pure docs + machine-readable rules)
    |
 skills/    what an agent can do           (portable skill / MCP-tool contracts: inputs, outputs, errors)
    |
 access/    how it gets GitHub + secrets   (token_for() interface + adapters; never holds a secret)
    |
 harness/   what runs the loop             (events in, messages/status out; factory = reference impl)
    |
 modules/   optional packages              (loaded only when fleet configuration lists them)
```

Each layer depends only on the layer below through a written contract. A skill never calls the factory; it calls
`access/` and returns a result the `harness/` contract defines. A harness can be swapped without touching
`process/` or `skills/`.

| Layer | Owns | Must not contain |
|---|---|---|
| [`process/`](process/) | Roles (Flo, Archie, Cody, Rev, Tessa, Thanos, UX Designer), workflows, QA contract, epic maps, phase rules, DoR/DoD, quality dial, secrets rule, work-online rule | Code, tool names of a specific harness |
| [`skills/`](skills/) | Skill definitions: DRAFT, AWS deploy, review, UX verdict, tally, board ops, work online, front-end conventions, QA, UX Designer | Credentials, harness API calls, adopter config |
| [`access/`](access/) | `token_for(identity, repos, permissions)`, secret-store interface, factory and standalone adapters | Private keys, tokens, real app ids |
| [`harness/`](harness/) | Event schema, agent message/status schema, loop contract, module loader | Copied factory code (link to it instead) |
| [`installer/`](installer/) | `factory fleet install`, `upgrade`, `approve` and `status` against an existing factory; runs the one install path ([`docs/it/install-path.md`](docs/it/install-path.md)) | Cloud credentials, Terraform, secret values |
| [`qa/`](qa/) | Reference runner for Tessa's browser checks | Secrets, production targets, merge or deploy actions |
| [`modules/cost/`](modules/cost/) | Optional cost module, including FinOps (engine, skill, registration and name setting) | Secrets, spending money |

## Hard rules

1. **Secrets never land in text.** Every skill and agent must refuse to write a secret into a file, commit, issue,
   comment, config, log, memory or any agent-readable store. See [`process/secrets-rule.md`](process/secrets-rule.md).
2. **The written spec is the source of truth.** If a harness behaves differently from `process/` or `skills/`, the
   harness is wrong. Specs are plain Markdown and YAML/JSON so external harnesses (Claude Desktop, IDE agents) can read them.
3. **Merge gate:** green CI plus an approval from a reviewer identity distinct from the author on the current head
   (see [`process/quality-dial.md`](process/quality-dial.md)). Docs-only PRs take the same review path as every other PR.
   A pin-only pull request in the deploy repo may merge on Rev's pin-check approval
   ([`process/pin-pull-requests.md`](process/pin-pull-requests.md)).
4. **One phase, one phase issue.** A phase is one dependency layer of an approved epic map (the longest chain of dependent slices), not a time box. A slice starts once the slices it depends on are accepted, and each slice ends with a demo. See [`process/phases.md`](process/phases.md).
5. **No story is Ready without a clean epic review and an approved epic map.** See [`process/epic-map.md`](process/epic-map.md) and [`process/quality-dial.md`](process/quality-dial.md).
6. **No adopter blur.** BCL instance details stay in `submind-aws`; other adopters' details never enter BeerCanLabs repos.
7. **Work happens online.** Committed means pushed, with a draft pull request on the first push. Issues are the
   backlog. Every item moves on the project board as the work moves. If there is no remote or no permission to
   push, stop and ask. See [`process/work-online.md`](process/work-online.md).

## Minimum Lovable Product

See [`MLP.md`](MLP.md): Product Portal (register products and DoR signers), DoR templates, the six fleet agents Flo, Archie, Cody, Rev, Tessa and Thanos, with the
UX Designer only if `fleet.uxDesigner` is set, GitHub access through the `access/` interface, and the v1 onboarding flow in
[`docs/onboarding.md`](docs/onboarding.md) (IT docs and product-team docs are separate). Install on an existing
factory with one command: [`docs/it/install.md`](docs/it/install.md).

## Relationship to `agentic-sdlc`

`BeerCanLabs/agentic-sdlc` is the current, factory-coupled implementation and stays as is. This repo is the
layered successor. [`docs/reuse-audit.md`](docs/reuse-audit.md) maps what moves over as-is, what needs an
adapter, and what gets rewritten. [`docs/rev-flip.md`](docs/rev-flip.md) designs the two-pass review round.
