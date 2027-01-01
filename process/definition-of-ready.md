<!-- rule-owner: agent -->
<!-- rule-for: flow, archie -->
# Definition of Ready

A story may start only when it passes every **required field** and every **lens** below, and the product team agreed to it: it
is for a demo of an [intent map the team approved](#stories-of-an-approved-intent-map), or every signer the product requires has signed its **current version**. Template: [templates/story.md](templates/story.md); machine-readable
form: [templates/story.schema.json](templates/story.schema.json) (checked by `process/templates/validate.mjs`).

## Required fields
<!-- rule-for: flow, archie, ux-designer -->

1. **Product and repo.** The product id, and the repo(s), each claimed by that product in the Product Portal.
2. **Goal.** One user-facing sentence: who gets what, and why.
3. **Acceptance criteria.** At least one, each written as **Given / When / Then**, each **observable** (a person or a
   test can see it happen) and **testable** (it names how it is verified: unit, integration, e2e, visual, manual
   check, or doc link). "Works well" or "is fast" is not a criterion; "Given 1,000 rows, when the page loads, then it renders
   in under 2 s (e2e timing test)" is.
4. **Scope.** In scope and out of scope. Fits one PR (under the review split limit) and one phase of the map
   (one dependency layer). A phase is not a clock. Split a story to fit a time box only when the product owner
   set one for that phase.
5. **Size.** An estimate in hours. Flo uses it to tell the owner how long the phase's slices should take, and
   to fit stories into a time box only when one was set for that phase.
6. **Dependencies.** Each named and either done or explicitly stubbed.
7. **Version.** A version number, bumped on every edit to goal, criteria or scope.
8. **Epic and slice.** The story names its own issue (`ref`), the epic it belongs to (`epic`) and the slice of that
   epic's map it is assigned to (`slice`). See [the epic gate](#the-epic-gate).
9. **UX grooming** (only when `fleet.uxDesigner` is set). A story that adds a new screen has Given / When / Then
   UX acceptance criteria that map to browser tests (`verify: e2e`) and a request for a mockup of that screen
   ([ux-grooming.md](ux-grooming.md)). When `fleet.uxDesigner` is unset, this field is not required.
10. **Layer and API contract.** The story is tagged `layer: frontend` or `layer: backend`, and records
   `api_contract` (`defines`, `consumes`, or `none`). A story that consumes a contract names the back-end story
   that defines it and lists that story in `dependencies` (API contract first). Independent stories, including a
   front-end story and an unrelated back-end story, have no dependency between them and can run in parallel. A
   front-end story also names accessibility, and a visual or browser check with where it runs. See
   [frontend.md](frontend.md).

## The epic gate
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie, rev -->

A story is Ready only when **all** of these hold, on top of the fields, lenses and signatures:

1. **It belongs to an epic** that uses the [epic template](templates/epic.md) and states a business outcome.
2. **The epic has an epic map** ([epic-map.md](epic-map.md)) that passes the validator.
3. **The epic's current text has a clean two-pass review** from Rev ([quality-dial.md](quality-dial.md#epic-review)).
   The record carries the sha256 of the reviewed text. An edit to the epic makes the review stale.
4. **The product team approved that map**: the epic issue carries `epic-map:approved`, and the version approved is the
   map's current version.
5. **The story is assigned to a slice** in that map, and that slice lists the story.

With an intent map (`epic-map-v3`), points 4 and 5 read: the product team approved the map on its page in the Product
Portal, which locks that revision; and the story names the map, its demo and that demo's slice, and its epic lists the
story. A map that differs from the approved revision is not approved. (Decided by Dale Sackrider, December 28, 2026.)

**While a changed intent map waits for approval, work goes on from the last approved one:** its stories stay Ready, and new
ones may start. (Decided by Dale Sackrider, December 28, 2026.) Once the team approves the changed map, that one counts:
demos that are the same on both go on with their stories, and changed ones start anew, so a story whose demo was changed or
is gone is not Ready.

A map approved on GitHub with the label has no earlier version to go on from: when it changes after approval, every story
of the epic loses Ready until the product team approves it again.
Flo re-checks the gate on every `epic-map-changed` and `epic-map-approved` event, and the reference checker applies
it with the epic, the map and the approval it is given; with none of them, a story is **not** Ready (fail closed).
Nothing here defines how the product team grooms or collaborates on a map; only that its approval is required.

## Stories of an approved intent map
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie, rev -->

The team's approval of an intent map is enough for its work to start. **Nobody signs its epic or its stories again**, whatever
`dor.signers` says. (Decided by Dale Sackrider, December 29, 2026.) Everything else on this page still holds: the required fields,
an answer to each lens, and Rev's clean review of the epic.

- **Why:** the team aligns on the intent map, not on the details. Nobody has to agree to the exact words of a story, nor to its
  architecture, security and testability answers. Rev and the jurors judge the pull request, and the team signs the demo off.
- **One approval is for one epic:** the one the map names (`epic.number`), or, when it names none, the first epic that was
  Ready with it. Another epic with the same map, or a later version of it, needs signatures or a map of its own. If the
  wrong epic came first, the team approves a version of the map that names the right one.
- **Not for** a map that is not approved, an older format (`epic-map-v1`, `epic-map-v2`), or a story whose demo was changed.

## The five lenses

Each lens is a short set of questions the story must answer. A product's configuration says which lenses need a
signature and from which role; the lenses themselves are fixed by the process.

| Lens | The story must answer | Typical signer role |
|---|---|---|
| **Product** | Is the goal worth doing now? Are the criteria what the user needs? Is scope cut to the smallest useful slice? | Product owner |
| **Design / UX** | What does the user see or do differently? Screens, copy, states (empty, error, loading), accessibility. "No user-facing change" is a valid answer. | Designer or product owner |
| **Architecture** | Which modules or services change? New dependencies, data model or API changes, and the rollback path. | Tech lead (or Archie, then a human) |
| **Security** | Does it touch auth, secrets, personal data, permissions, network egress or deploy? If yes, which rule applies; this sets the quality dial to `strict` for its PR. | Tech lead or security reviewer |
| **Testability** | How each criterion is verified, what test data is needed, and, if the product deploys, the smoke check that proves it in the configured environment. | Tech lead or QA |

## Signers are configurable per product
<!-- rule-owner: dale -->

The Product Portal stores, per product, a `dor.signers` list (see [tunables.md](tunables.md)):

```yaml
dor:
  signers:
    - role: product_owner
      lenses: [product, design]
      min: 1
    - role: tech_lead
      lenses: [architecture, security, testability]
      min: 1
```

- Every lens must be covered by at least one signer entry. The default is the two-signer setup above.
- A signer signs by role; the portal maps roles to people. One person may hold two roles only if the product's
  configuration allows it (`dor.allow_same_person_multiple_roles`, default `false`).
- A signature records signer, role, lenses, story version and time. A version bump voids signatures on the lenses
  whose content changed.
- Agents never sign. Archie may draft lens answers; a human signs them.

## Ready checks use the approval count
<!-- rule-owner: agent -->

The quality loop checks each story against **that product's** story Definition of Ready: the fleet fields and
lenses above, plus the product's own `dor.template`, `dor.signers` and `dor.allow_same_person_multiple_roles`.
A product with no overrides uses the defaults. Two products with different Ready rules can therefore disagree
on the same story shape.

A signature counts toward Ready only when the same checker that decides grooming approvals would count it
([approval.md](approval.md)): the signer is on the product team, holds the role they signed as, and signed the
story's current version. Agents never sign. The roles that may sign Ready are the roles named in that product's
`dor.signers`. A missing team counts no signatures (fail closed).

The reference quality loop is `portal/src/quality/loop.ts`. The portal applies it at
`POST /api/products/:id/ready`.

There the request brings only the documents. The portal looks up the decisions in its own records:

- **The map's approval**: for an intent map the lock made when the team approved it on its page; for an older map the
  approvals recorded on the grooming item `map-<epic number>`.
- **Rev's review of the epic**: the review Rev recorded with `PUT /api/products/:id/epic-reviews/<epic number>`.
- **Signatures**: a signature counts only when its signer recorded an approval in the portal, in the same role and for
  the same version, on the item `story-<number>` (or `epic-<number>` for an epic).

Approvals are matched to the text that was approved ([approval.md](approval.md#versions-and-content)), so a story or map
that says something else has none. Record the item with its text (`content`) before people approve it; breaking an
approved epic into stories does this for each story.

A map label, approved version, review or signature in the request that the portal has no record of is listed under
`unverified`, and the story is not ready. `ready_if_claims_hold` says whether it would be ready if they were all true.

## Epics

An epic may start review when it has an outcome, out-of-scope list, success measure and the product lens signed (not with an
[approved intent map](#stories-of-an-approved-intent-map)), **and** an epic map that passes the validator. Team approval is not required to start the review. After a clean
two-pass review the epic is passed to the team. An epic is Ready when that review is clean for its current text
**and** the map is approved by the product team at its current version. Its stories each need their own DoR,
including [the epic gate](#the-epic-gate). Template: [templates/epic.md](templates/epic.md).


The DRAFT architecture check is **not** part of the base default Epic Definition of Ready. Fleet setup asks whether
the company uses DRAFT. Only when the DRAFT add-on is on does an epic also need to record the architecture check
against DRAFT, with gaps listed ([addons/draft/](../addons/draft/)). When the add-on is off, that rule is absent.
