# Cost module

Optional package. The fleet loads it only when configuration lists `cost`.

When loaded, a product record may carry:

| Field | Meaning |
|---|---|
| `costCenter` | Cost center id the product bills against |
| `biller` | Biller id for this product on that cost center |

Schema: [`schema.json`](schema.json). No secrets belong in these fields.

With the module off, the product record has neither field.

## FinOps

The FinOps engine, skill, agent registration and name setting live in this package. Core does not import them.

| Piece | Where |
|---|---|
| Engine | [`finops.ts`](finops.ts) |
| Skill | [`skills/finops/`](skills/finops/) |
| Agent registration | [`registration.ts`](registration.ts) |
| Name setting | `module_config.cost.finops.name` (default `Finley`), read by [`names.ts`](names.ts) |

The loader exposes the contributed FinOps agent through `contributedAgents()`. Core registration lists Flow, Cody and Rev only.
