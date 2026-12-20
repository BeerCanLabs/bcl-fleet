<!-- rule-owner: agent -->
# Ad hoc small work

A single-story request against one repo can enter the fleet without a planned batch of work. It goes through
**triage** first. Triage finds the product from the repo; the requester does not name the product. After the
product is recorded, **Archie checks the size**. A request that is too big for one story is sent to grooming
and stays in the backlog.

This file covers the intake, the product lookup, and the size check. The start check is a later step on this
path and is not required for a request to be recorded, sized, or sent to grooming.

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
7. The recorded request stays in the backlog.

Lookup is by the request's repo only. It returns a product id and nothing else about other products.

## Size check

After the product is recorded, Archie checks whether the request fits one story.

1. Archie assesses the request: **scope** (`single-change`, `multi-change`, `cross-repo`), **effort**
   (`hours`, `days`, `weeks`), **risk** (`low`, `medium`, `high`), a short **rationale**, and whether the
   request should be **split**.
2. Size is taken from a fixed table, so the result does not depend on which model read the request:
   - **S**: one change, hours, not high risk.
   - **M**: one change over days, or one change at high risk.
   - **L**: several changes, or weeks of work.
   - **XL**: more than one repo.
3. The request **fits one story** when the size is S or M and Archie did not suggest splitting it.
4. A request that fits one story is recorded as `sized` and stays in the backlog. This slice does not start it.
5. A request that is **too big for one story** (size L or XL, or Archie suggested splitting) is **sent to
   grooming**: status `grooming`, rejected for execution on the small-work path, and it **stays in the
   backlog**. Grooming is how that work is broken into stories ([phase-breakdown.md](phase-breakdown.md)).
6. If the size assessment is missing or invalid, the size check records nothing new and the request stays
   `triaged` in the backlog (`size_invalid`). Work does not start.
7. There is no cap on how many single-story requests may be in the backlog at once.

The size check does not start the work.

## What this path does not do yet

This slice does not run the start check and does not start the work. Those belong to a later slice of the
same path.
