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

### Where the models and prices come from

A portal pointed at a factory reads them there for each estimate, with the factory authorization of the person who asks
(`portal/src/setup/factory-prices.ts`): the model list with its prices, each agent's current model, and the models granted to
the juror helper. When one of these cannot be read, or a model has no price, the estimate is refused and says which; no
figure is guessed. The factory's ledger only confirms which model an agent last ran on, so an estimate does not need it.

The agents' ids are `<PORTAL_FLEET_COMPANY>-<agent>`, as the install gives them, or `PORTAL_<AGENT>_AGENT_ID` where that is
set, and `finley`. `PORTAL_ROLE_AGENTS` (JSON) replaces them all. Tests: `portal/test/live-estimate.test.ts`.
