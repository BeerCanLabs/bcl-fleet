<!-- rule-owner: dale -->
# Scale: one event stays on one product

The fleet has to stay fast at hundreds of repos. Work that concerns one pull request, one story, or one product
must not grow with the number of repos in the fleet.

## Invariant

- An event about one pull request, story, or product names that product and that repo. The harness and the
  agents act on that repo only.
- No such event lists, scans, or reads settings for every repo in the fleet.
- A repo's settings are read for that repo when needed: the product record in the Product Portal, then that
  product's resolved configuration, then that repo's own `sdlc.yaml` if the product uses one. Agents do not
  carry a fleet-wide config blob, and adding a repo to the fleet does not require redeploying the agents.
- Recovery scans (for example after an un-pause) run per product, or are bounded and resumable. One run never
  walks the whole fleet in a single serial pass.

## GitHub-call budget

One review round and one story start make a fixed number of GitHub calls. The count is the same at 1 fleet
repo and at 300 fleet repos. The reference budget and the test that checks it live in
[`docs/scale.md`](../docs/scale.md) and `portal/test/scale.test.ts`.

## What this does not cover

Per-team run queues and isolation are a separate concern. A harness may still list registered products when an
operator asks for a fleet inventory; that path is not on a pull-request, story, or product event.
