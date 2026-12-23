# Fleet installer

Fleet setup installs the SDLC fleet for an adopting company. DRAFT (the Deployable Reference
Architecture Framework Toolkit) is required: setup always turns the DRAFT add-on on and asks only
which repo is the company's drafting table.

Nothing in this installer flow names the fleet vendor. The company sees its own repositories and
its own drafting table.

## Drafting table

Setup proposes `<org>/<company-slug>-drafting-table`, built from the GitHub organization and the
company name. The admin either:

- **accepts the proposal.** Setup pulls in the DRAFT installation
  (`https://github.com/getdraft/draftsman`) so the company can set up the drafting table there, and
  records `want-to-adopt`. The DRAFT install script is interactive: the company (or its assistant)
  then runs the drafting-table bootstrap from that checkout.
- **names the repo where DRAFT is already installed.** Setup records `already-adopted` and pulls
  nothing in. A bare name is a repo in the chosen organization; `owner/name` is used as given.

Either way the Epic Definition of Ready and the working agreement include the DRAFT architecture
check. There is no "No DRAFT" answer. A configuration saved before DRAFT was required that says
`no-draft` (or `adoption: none`) is read as not set up yet, and setup asks for the drafting table again.

## What setup writes

| File | Contents |
|---|---|
| Fleet configuration | `draft.enabled: true`, `draft.adoption` and `draft.drafting_table` |
| Epic Definition of Ready | [process/dor.epic.yaml](../process/dor.epic.yaml) plus the DRAFT architecture check |
| Working agreement | [process/working-agreement.md](../process/working-agreement.md) plus the DRAFT section |

The DRAFT add-on lives in [addons/draft/](../addons/draft/). The setup command is:

```bash
node portal/src/setup/cli.ts --org acme --company Acme --install-dir ./draft-framework --out-dir ./fleet-setup   # asks, proposing acme/acme-drafting-table
node portal/src/setup/cli.ts --org acme --drafting-table architecture --out-dir ./fleet-setup                    # DRAFT already in acme/architecture
```

`--answer already-adopted|want-to-adopt` overrides how the drafting table is recorded; `--answer no-draft`
is refused.

A deployment that already uses DRAFT keeps the architecture check by turning the add-on on:

```bash
node portal/src/setup/cli.ts --keep-existing-draft --drafting-table org/drafting-table --out-dir ./fleet-setup
```

## Other setup steps

The rest of fleet setup (factory sign-in, agents, repos, GitHub Apps, models) is the installer's
own flow. This DRAFT step runs during that setup and writes only names and rules, never secrets.
