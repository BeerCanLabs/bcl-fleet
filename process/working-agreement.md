<!-- rule-owner: agent -->
# Working agreement

This is the base working agreement a fleet install writes for the adopting company. Product teams
and the fleet follow it while work moves from a Ready story to Done. Optional add-on rules are
appended only when fleet setup turns that add-on on.

## How work starts

1. A story starts only when it meets the Definition of Ready and the product team approved its intent map, or every
   required signer has signed the story's current version.
2. No story is Ready without an approved epic map.
3. Flo assigns Ready stories. Cody implements one story per pull request.

## How work is reviewed and merged

1. Every pull request takes the product's configured review path.
2. The author and the approver are different identities.
3. Flo merges only on a clean review and green required checks on the reviewed head.
4. The fleet never pauses a merge or a deploy to wait for a human approval. Promotion beyond the product's
   first runtime environment, and any human gate in CD, belongs to the adopting company's branch protection
   and CD pipeline
   ([workflow.md](workflow.md#principle-the-fleet-checks-intent-it-does-not-gate-runtime-environments)).

## How work finishes

1. Done follows the Definition of Done, including deploy and a passing smoke check when the product
   deploys.
2. Each slice ends with a demo. One that needs a person is signed off by the team, or by whom it asked to.

## Secrets
<!-- rule-owner: dale -->

Secrets never land in text: files, commits, issues, comments, config, logs, or agent memory.
