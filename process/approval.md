<!-- rule-owner: agent -->
<!-- rule-for: flow, archie -->
# Approvals from the right people

An approval of a grooming item (an epic, an epic map, or another versioned item the product team signs) counts
only when it comes from the right person and only for the item's current version. This file is the rule the
reference checker applies. Later slices may use the same count; they do not change it.

## Product approval rule

Each product stores `approval_rule.roles` in the Product Portal (see [tunables.md](tunables.md)): the roles
whose approval counts. Role names are whatever the product team uses. The default is `product_owner`.

The product also stores a **team**: members, each with an id and a role. Registration seeds the team from the
PM (`product_owner`) and the tech lead (`tech_lead`) unless a team is given.

## Who may change the team or the approval rule

Only a signed-in person may change a product's team or its product config, including `approval_rule`
(`PUT /api/products/:id/config`).

- **Anyone on the team** may add a person, who gets the role `member`, and take off themselves and anyone with that role
  (the product's page, or `POST /api/products/:id/team`).
- The **product owner on that product's team** (a team member whose role is `product_owner`) may also take off anyone else,
  give people their roles (`PUT /api/products/:id/team`) and change the approval rule.
- The **recorded owner**, the signed-in person who registered the product, may do what the product owner may only while **no
  product owner is on the team**, so they can set the team up at the start. Once there is one, a recorded owner who is
  not a product owner may not, including after a product owner removes them from the team.
- The last product owner stays, and nobody leaves the team empty.

`member` is no role that approves, unless the product's approval rule names it. Anyone not signed in gets 401. A signed-in
person who may not make the change gets 403 or 404, and a change that would leave the team without its last person or product owner is
refused with 409.

Registration may set the team only for a signed-in person, and only for their own team: the signed-in person
must be on the team they give. A signed-in `POST /api/products` records the caller as the product's owner, and so does
the signed-in registration route `/portal-api/products`, which does not take a team from the body. When no team is
given, the team is seeded from the PM and the tech lead. `POST /api/products` from someone not signed in gets 401.

## When an approval counts

An approval records the member id, the role they approve as, the item, and the item version they approved.

It **counts** only when all of these hold. The first that fails decides the class:

1. **Member.** The id is a member of this product's team. Anyone else, and any agent identity, is `ignored`.
2. **Role held.** The recorded role equals that member's role on the team. A person cannot approve for a role
   they do not hold (`ignored`).
3. **Role required.** That role is one of `approval_rule.roles`. A team member whose role the rule does not
   require is `ignored`.
4. **Current version.** The recorded version equals the item's current version. A lower stamp is `stale` and
   does not count. A higher stamp is `invalid`.
5. **Same content.** When the item's content is recorded, the approval names that content. An approval of other
   content, or one that does not say what content it covers, is `stale`.

## Versions and content

- An approval stores a fingerprint (SHA-256) of the content it covers. The version number, the signatures and the order
  of keys are left out of it; everything else counts.
- Content that changes gets a new version, whatever version was asked for. The same content keeps its version and its
  approvals. Going back to earlier content is a change too, and needs a new approval.
- A version never goes down. A request to lower it is refused (409 `item_version_conflict`).
- An approval may name the versions or the fingerprint the person was shown. When the item has moved on since, nothing is
  recorded (409 `item_version_conflict`).
- An approval recorded before fingerprints existed stays in the file, but it does not count for an item whose content is
  known, because nothing shows what it covered. The person approves once more. An item that only ever had a version number
  counts approvals by version, as before.

A member without the required role does not count. A required approver approving an older version does not
count. The right role approving the current version counts.

The checker fails closed: a missing team, an empty approval rule, or an unknown item counts nothing.

Ready checks use this same count. A story signature counts toward Ready only when this checker would count it
for the product team and the current story version. The roles that may sign Ready are the product's
`dor.signers` roles ([definition-of-ready.md](definition-of-ready.md)).

The gate that only approved epics move on uses this same count
([grooming.md](grooming.md#only-approved-epics-move-on)). An epic or epic map with no counting approval for its
current version cannot be broken into stories.

## Reference implementation
<!-- rule-for: none -->

`portal/src/approval/count.ts` classifies one approval. The portal API records items and approvals and reports
which approvals count:

- `GET` / `PUT /api/products/:id/team`
- `POST /api/products/:id/items` and `PUT .../items/:itemId` (current version, and the item's text as `content`)
- `POST` / `GET /api/products/:id/items/:itemId/approvals`

Any harness may reimplement the checker; this rule is the contract.
