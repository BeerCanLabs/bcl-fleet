# DRAFT add-on

Optional fleet add-on for companies that use DRAFT (the Deployable Reference Architecture Framework Toolkit).

The base fleet install does **not** include the DRAFT architecture check. Fleet setup asks whether the
company uses DRAFT and turns this add-on on only for two answers:

| Setup answer | What setup does | Add-on |
|---|---|---|
| Already adopted | Asks for the drafting table repository and points fleet configuration at it | on |
| Want to adopt | Pulls in the DRAFT installation so the company can set up a drafting table | on |
| No DRAFT | Leaves DRAFT out of the Definition of Ready and the working agreement | off |

When the add-on is on, setup appends:

- [dor.epic.addon.yaml](dor.epic.addon.yaml) to the Epic Definition of Ready
- [working-agreement.addon.md](working-agreement.addon.md) to the working agreement

When the add-on is off, those files are not applied, and the company's Definition of Ready and
working agreement contain no DRAFT rule.

Existing deployments that already use DRAFT keep the check by turning this add-on on and naming
their drafting table repository.
