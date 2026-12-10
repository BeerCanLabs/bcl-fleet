# Definition of Ready

A story may start only when it passes every **required field** and every **lens** below, and every signer the product
requires has signed its **current version**. Template: [templates/story.md](templates/story.md); machine-readable
form: [templates/story.schema.json](templates/story.schema.json) (checked by `process/templates/validate.mjs`).

## Required fields

1. **Product and repo.** The product id, and the repo(s), each claimed by that product in the Product Portal.
2. **Goal.** One user-facing sentence: who gets what, and why.
3. **Acceptance criteria.** At least one, each written as **Given / When / Then**, each **observable** (a person or a
   test can see it happen) and **testable** (it names how it is verified: unit, integration, e2e, manual check, or
   doc link). "Works well" or "is fast" is not a criterion; "Given 1,000 rows, when the page loads, then it renders
   in under 2 s (e2e timing test)" is.
4. **Scope.** In scope and out of scope. Fits one PR (under the review split limit) and one sprint.
5. **Size.** An estimate in hours, used by sprint planning.
6. **Dependencies.** Each named and either done or explicitly stubbed.
7. **Version.** A version number, bumped on every edit to goal, criteria or scope.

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

## Epics

An epic is Ready when it has an outcome, out-of-scope list, success measure and the product lens signed. Its
stories each need their own DoR. Once stories and their dependencies are defined, Archie (or the author) groups
`stories` into demonstrable `slices` — each with an observable `demo` moment and acyclic slice dependencies — and
publishes the visual slice map on the epic ([sprint-breakdown.md](sprint-breakdown.md)). Template:
[templates/epic.md](templates/epic.md).
