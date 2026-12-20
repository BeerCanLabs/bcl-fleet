<!-- rule-owner: agent -->
# Ad hoc small work

A single-story request against one repo can enter the fleet without a planned batch of work. It goes through
**triage** first. Triage finds the product from the repo; the requester does not name the product.

This file covers the intake and the product lookup. Later steps on this path (size check, start check) are
separate and are not required for a request to be recorded against a product.

## Intake

1. A requester submits one story against exactly one repo (`owner/name`).
2. The request does not need an approved epic map, a phase, or a named product.
3. Triage looks the repo up in the product registry (exact `owner/name`, matched case-insensitively).
4. Triage **records** the product on the request:
   - If a registered product claims the repo, that product is recorded (`productSource: registered`).
   - If no registered product claims the repo, the **fallback product** is recorded (`productSource: fallback`).
5. The fallback product id is instance configuration. The default id is `fallback`. The fallback product does
   not claim the unregistered repo; it is only the product triage records for that request.
6. If the registry lookup is unavailable, triage records nothing and no work starts (`lookup_unavailable`).

Lookup is by the request's repo only. It returns a product id and nothing else about other products.

## What this path does not do yet

Triage in this slice does not size the request and does not start the work. Those checks belong to later
slices of the same path.
