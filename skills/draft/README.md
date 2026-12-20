# DRAFT (Deployable Reference Architecture Framework Toolkit)

DRAFT is an **optional installer add-on**, not a default fleet rule.

Fleet setup asks whether the company uses DRAFT, with three answers: already adopted, want to adopt, or no DRAFT.
The architecture check is added to the Epic Definition of Ready and the working agreement only when the add-on is on.
See [addons/draft/](../../addons/draft/) and [docs/fleet-installer.md](../../docs/fleet-installer.md).

`aws-deploy` still takes an adopter-declared target. DRAFT, when present, is the company's architecture catalog
(the drafting table), not a hard requirement for deploy.
