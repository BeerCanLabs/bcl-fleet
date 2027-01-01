# Cost module

Optional package. The fleet loads it only when configuration lists `cost`.

When loaded, a product record may carry:

| Field | Meaning |
|---|---|
| `costCenter` | Cost center id the product bills against |
| `costCenterOwner` | Person who owns that cost center |
| `biller` | Biller id for this product on that cost center |

Schema: [`schema.json`](schema.json). No secrets belong in these fields.

With the module off, the product record has none of those fields, and no estimate, billing approval or charge appears.

## FinOps

The FinOps engine, skill, agent registration and name setting live in this package. Core does not import them.

| Piece | Where |
|---|---|
| Engine | [`finops.ts`](finops.ts) |
| Live factory estimates | [`estimates.ts`](estimates.ts), [`factory.ts`](factory.ts); runs and tokens in [`usage.ts`](usage.ts) |
| Estimate compared with recorded cost | [`compare.ts`](compare.ts) |
| Charges | [`charges.ts`](charges.ts); the running portal keeps them in `run-costs.json` |
| Billing approval | [`billing.ts`](billing.ts) |
| Billing and estimates kept across a restart | [`kept.ts`](kept.ts): `billing.json`, `estimates.json` |
| Skill | [`skills/finops/`](skills/finops/) |
| Agent registration | [`registration.ts`](registration.ts) |
| Name setting | `module_config.cost.finops.name` (default `Finley`), read by [`names.ts`](names.ts) |

The loader exposes the contributed FinOps agent through `contributedAgents()`. Core registration lists Flo, Cody and Rev only.

Estimates use each agent's live factory model and the factory model list. There is no hard-coded default model or price table.

### Where the recorded costs come from

With a service token ([flow-handoff.md](../../docs/flow-handoff.md), section 7), or else the sign-in of someone of a product's team, and `PORTAL_FLEET_COMPANY`, the portal reads
what each run of the six agents and of the jurors cost from the factory's ledger, at every run check (90 seconds), whether or
not this module is on (`portal/src/stories/factory-costs.ts`):

- The factory writes a ledger row with its price for each model call. A run's cost is the sum of its rows. It is set in the
  run's one row of `run-costs.json`, never added to it, so nothing is counted twice. It counts while the run goes on, and is
  charged to the cost center once, two minutes after the run ended. A call that reaches the ledger later changes the row,
  and the approval that is still pending; an approval that was given stays as it was given.
- The factory does not know products. A run belongs to the product it asked the portal about (the factory signs which run is
  calling), or else to the product of the run it helps or that woke it, or to the product the portal started it for. A run
  with none of these counts toward no budget; the portal logs its cost an hour after it ended.
- An agent says what a run was for (`stories_record_cost`), and the portal then reads its cost at once. Until somebody says
  it, the run counts toward the phase in progress, and toward no review round. A report cannot move a run to another product,
  and people cannot report runs here.
- A cost that an agent names is used only until the factory's is known.

When the ledger cannot be read, budgets count what Flo reports, as without a service token. The portal says why in its log
and to the fleet admin, in the setup item **Run costs**. A portal that runs on the factory cannot be given a token
and reads with a sign-in ([install-path.md](../../docs/it/install-path.md), "Budgets need the runs' costs"). A run
that is not settled yet is kept in `open-runs.json`. Finley works for the whole factory, so his runs are not read; Flo
reports them. Infrastructure is not in the ledger. Tests: `portal/test/factory-costs.test.ts`.

### Where the models and prices come from

A portal pointed at a factory reads them there for each estimate, with the factory authorization of the person who asks
(`portal/src/setup/factory-prices.ts`): the model list with its prices, each agent's current model, and the models granted to
the juror helper. When one of these cannot be read, or a model has no price, the estimate is refused and says which; no
figure is guessed. The factory's ledger is not asked, and the estimate says so.

The agents' ids are `<PORTAL_FLEET_COMPANY>-<agent>`, as the install gives them, or `PORTAL_<AGENT>_AGENT_ID` where that is
set, and `finley`. `PORTAL_ROLE_AGENTS` (JSON) replaces them all. Tests: `portal/test/live-estimate.test.ts`.
