# Fleet installer

Fleet setup installs the SDLC fleet for an adopting company. During setup the installer asks
whether the company uses DRAFT (the Deployable Reference Architecture Framework Toolkit).

Nothing in this installer flow names the fleet vendor. The company sees its own repositories,
its own drafting table, and the three DRAFT answers below.

## DRAFT question

Setup asks one question with three answers:

1. **Already adopted.** The company already has a drafting table.
2. **Want to adopt.** The company wants DRAFT and does not have a drafting table yet.
3. **No DRAFT.** The company does not use DRAFT.

### Already adopted

Setup asks for the company's drafting table repository (`org/name`), writes that repository into
the fleet configuration, and turns the DRAFT add-on on. The Epic Definition of Ready and the
working agreement then include the DRAFT architecture check.

### Want to adopt

Setup pulls in the DRAFT installation (`https://github.com/getdraft/draftsman`) so the company can
set up a drafting table, asks for the drafting table repository they will use, points the fleet
configuration at it, and turns the DRAFT add-on on.

The DRAFT install script is interactive. Setup fetches the toolkit; the company (or its assistant)
then runs the drafting-table bootstrap from that checkout.

### No DRAFT

Setup leaves the DRAFT add-on off. The company's Definition of Ready and working agreement contain
no DRAFT rule at all. The DRAFT item is not left in place for the team to edit out later.

## What setup writes

| File | Base install (no DRAFT) | DRAFT add-on on |
|---|---|---|
| Fleet configuration | `draft.enabled: false` | `draft.enabled: true` and `draft.drafting_table` |
| Epic Definition of Ready | [process/dor.epic.yaml](../process/dor.epic.yaml) | base list plus the DRAFT architecture check |
| Working agreement | [process/working-agreement.md](../process/working-agreement.md) | base agreement plus the DRAFT section |

The DRAFT add-on lives in [addons/draft/](../addons/draft/). The setup command is:

```bash
node portal/src/setup/cli.ts --answer already-adopted --drafting-table org/drafting-table --out-dir ./fleet-setup
node portal/src/setup/cli.ts --answer want-to-adopt --drafting-table org/drafting-table --install-dir ./draft-framework --out-dir ./fleet-setup
node portal/src/setup/cli.ts --answer no-draft --out-dir ./fleet-setup
```

A deployment that already uses DRAFT keeps the architecture check by turning the add-on on:

```bash
node portal/src/setup/cli.ts --keep-existing-draft --drafting-table org/drafting-table --out-dir ./fleet-setup
```

## Other setup steps

The rest of fleet setup (factory sign-in, agents, repos, GitHub Apps, models) is the installer's
own flow. This DRAFT step runs during that setup and writes only names and rules, never secrets.
