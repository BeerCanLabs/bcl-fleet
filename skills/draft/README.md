# DRAFT (Deployable Reference Architecture Framework Toolkit)

DRAFT is **required by the fleet's design**, even when the adopting company does not use DRAFT yet.

Fleet setup asks whether DRAFT is already installed in the company's drafting table, with two answers: already
adopted (name the drafting table repository) or want to adopt (setup sets DRAFT up there). There is no "no DRAFT"
answer. The architecture check is always part of the Epic Definition of Ready and the working agreement.
See [addons/draft/](../../addons/draft/) and [docs/fleet-installer.md](../../docs/fleet-installer.md).

DRAFT is the company's architecture catalog, and it is where the company's infrastructure guidelines come from.
Today `aws-deploy` and Thanos still take an adopter-declared target and a fixed stack. Building from DRAFT instead
is tracked in #199.
