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
