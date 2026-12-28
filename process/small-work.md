<!-- rule-owner: agent -->
<!-- rule-for: flow, archie -->
# Ad hoc small work

A single-story request against one repo can enter the fleet without a planned batch of work. It goes through
**triage** first. Triage finds the product from the repo; the requester does not name the product. After the
product is recorded, **Archie checks the size**. A request that is too big for one story is sent to grooming
and stays in the backlog. A request that fits one story is started only when **Flo's start check** allows.

This file covers the intake, the product lookup, the size check, and the start check.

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
4. A request that fits one story is recorded as `sized` and stays in the backlog until the start check.
5. A request that is **too big for one story** (size L or XL, or Archie suggested splitting) is **sent to
   grooming**: status `grooming`, rejected for execution on the small-work path, and it **stays in the
   backlog**. Grooming is how that work is broken into stories ([phase-breakdown.md](phase-breakdown.md)).
6. If the size assessment is missing or invalid, the size check records nothing new and the request stays
   `triaged` in the backlog (`size_invalid`). Work does not start.
7. There is no cap on how many single-story requests may be in the backlog at once. Only requests nobody has sized yet are
   limited, to 200 for each person, so that one person cannot flood triage.

The size check does not start the work.

## Start check
<!-- rule-for: flow -->

Flo runs the start check **before** small work starts. The check can only refuse or wait. It never grants a
start that triage or the size check would not allow.

1. Only a request that the size check recorded as fitting one story (`sized`) may start. A request that is
   still `triaged`, or that was sent to `grooming`, does not start.
2. With **no module** registered, a sized request is allowed and the work starts. The request leaves the
   backlog (`status: started`, `inBacklog: false`).
3. A **module** may add a refusal. Given a refusing module, the work does not start. Flo records the
   refusal **on the request** (`status: refused`, the module name, and the reason) and the request stays in
   the backlog.
4. A module that throws, or that answers anything other than `{ ok: true }` or `{ ok: false, reason }` with a
   one-line reason, refuses the start. The check fails closed.
5. Given a **deploy freeze** on the product, small work **waits**: it does not start, the wait is recorded on
   the request (`status: waiting`), and the request stays in the backlog. When the freeze lifts, Flo may run
   the start check again.
   Small work **waits** in the same way while the budget of the phase in progress is spent
   ([phases.md](phases.md#budget-caps-spend)), because its cost counts toward that budget. The portal
   is not told when a phase closes, so the phase in progress is the one that started a story last, until the next phase
   starts one. Small work has no round budget.
6. The cost module's refusal is out of scope for this path. The start check is the seam that module will use
   later; this slice does not implement billing.
7. Starting a request that already started returns that record unchanged.

The start check is a refusal-only control. A harness that starts small work without running it is wrong.
