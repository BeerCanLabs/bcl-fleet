# Cost module

Optional package. The fleet loads it only when configuration lists `cost`.

When loaded, a product record may carry:

| Field | Meaning |
|---|---|
| `costCenter` | Cost center id the product bills against |
| `biller` | Biller id for this product on that cost center |

Schema: [`schema.json`](schema.json). No secrets belong in these fields.

With the module off, the product record has neither field.
