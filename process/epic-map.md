<!-- rule-owner: agent -->
<!-- rule-for: archie -->
# Epic map
<!-- rule-for: flow, archie -->

An epic map lets the product team see **how many slices an epic has** and **how many phases it needs** before any
work starts, and approve that picture. This file is the procedure for Archie (or whoever breaks work down when Archie
is not enabled) and the rules the validator enforces.

```mermaid
flowchart LR
  A["Archie writes<br/>the data file"] --> B["Validator<br/>checks the rules"]
  B --> C["Renderer<br/>makes SVG + table"]
  C --> R["Rev runs a<br/>two-pass epic review"]
  R -- surviving findings --> A
  R -- clean --> D["Product team<br/>approves the map"]
  D --> E["Stories become Ready"]
  E --> F["Phases run,<br/>one demo per slice"]
```

## The three words
<!-- rule-for: flow, archie -->

| Word | Meaning |
|---|---|
| **Slice** | The smallest cluster of work that can be demonstrated. One slice = one demo. |
| **Phase** | One dependency layer, not a time box. The minimum number of phases equals the longest chain of dependent slices. A slice with no dependencies is phase 1; every other slice is in phase `1 + the latest phase among its dependencies`. Slices in a phase depend only on earlier phases, so slices that do not depend on each other can run without waiting. Each slice is demoed and accepted before any slice that depends on it starts. The phase is the grouping and the demo unit. |
| **Demo N** | The slice's number, counted in phase order. The map's headline is `N slices (demos) · M phases (longest chain)`. |

A phase is the grouping and the demo unit, and one phase issue ([phases.md](phases.md)). It is not a time box. Do
not estimate phases and do not add phases to fill a calendar: the number of phases is the longest chain of
dependent slices. An epic may be one demonstrable chunk (one phase) or many. A slice waits only for the slices it
depends on, not for unrelated slices in an earlier phase. Independent slices can be worked and demonstrated at any
time without waiting.

## Initiative

The hierarchy is Initiative, then Epics, then Slices and their Demos. Phases are the order the dependencies force, never sprints.

- **Trigger.** Create an Initiative only when a body of work needs **2 or more Epics** to deliver one coherent outcome.
- **One epic, no Initiative.** If a PRD or request fits cleanly inside 1 Epic, skip the Initiative entirely and create the Epic directly. Do not add a wrapper layer for its own sake.
- **PRD mapping.** By default, a well-scoped PRD maps 1:1 to either an Epic (single-epic scope) or an Initiative (multi-epic scope).
- **Splitting.** Archie proposes splitting one PRD or document into **multiple Initiatives** only when it bundles genuinely unrelated outcomes with separate dependency graphs: different goals, independent release tracks, and no shared dependency chain.

An Initiative Map uses the same rows-and-columns swim-lane picture as an epic map: epics are the boxes, dependency layers are the columns, and parallel tracks and merge rows are the swim lanes. Each epic box links to that epic's Epic Map, and each Epic Map that belongs to an Initiative carries a link back to its parent Initiative Map.

An Initiative Map is informational only and has no approval gate. Only the nested Epics and their Epic Maps require product-team approval.

## What Archie writes, and what is generated

Archie writes **one file**: the data file `docs/epic-maps/epic-<number>.yaml` in the product repo
(template: [templates/epic-map.yaml](templates/epic-map.yaml), schema: [templates/epic-map.schema.json](templates/epic-map.schema.json)).
It holds the epic number and title, the epic's stories, the slices (id, demo number, short name, stories, demo line,
depends on), the phases (each with its "working at end" line), related issues, and, when parallel slices share a
name, the optional `shared_contract` list of pinned names.

Everything the product team looks at is **generated from it with no model in the loop**:

| File | What it is |
|---|---|
| `epic-<number>.svg` | The picture: headline, phase columns, slice cards with "depends on" chips, a "Working at end of phase N" line under each column. Renders inline on GitHub. |
| `epic-<number>.md` | The headline, the SVG, the slice table, the "working at end" lines, related issues, the shared-contract table when that list is present and non-empty, and a Mermaid fallback. |

```bash
node portal/src/epicmap/cli.ts check  docs/epic-maps/epic-<number>.yaml   # rules + generated files are current
node portal/src/epicmap/cli.ts render docs/epic-maps/epic-<number>.yaml   # writes the .svg and .md beside it
```

JSON initiative and epic maps use the shared design system instead. Fleet skills and local command-line users run the same CLI:

```bash
./sdlc-map validate docs/maps
./sdlc-map build docs/maps --out docs/maps/html
```

Archie never writes or edits the `.svg` or `.md`. `check` fails when they are not exactly what the data file renders
to, so a stale picture cannot be committed. Run `check` in the product repo's CI on every file under `docs/epic-maps/`.

## How to cut the map

1. **List the epic's stories** and the outcome the epic delivers.
2. **Cut slices.** For each story ask: can part of it be shown on its own? If so it is more than one slice (for
   example one story split into an AWS slice and a GCP slice). Keep cutting until each slice has one thing a person can
   see. If two stories are only demonstrable together, they are one slice. Write the demo line as something visible.
3. **Write the dependencies.** For each slice, list the slices it needs working first.
4. **Derive the phases.** The minimum number of phases equals the longest chain of dependent slices. A slice with
   no dependencies is in phase 1. Every other slice is in phase `1 + the latest phase among its dependencies`.
   That derivation is the chain: do not add a phase for a calendar or an estimate, and do not move a slice later
   "to balance the load". An epic may be one phase or many. Dependent slices are demonstrated in order; independent
   slices do not wait on each other.
5. **Number the demos** 1..N in phase order.
6. **Write one "working at end of phase N" line per phase**: a plain sentence saying what the product team will see
   working.
7. **Pin shared names** when two or more slices will run in parallel and share a setting, variable, config key,
   schema field, API contract, or Terraform input/output. Write them in `shared_contract` (see
   [Parallel-build naming consistency](#parallel-build-naming-consistency)).
8. **Run `check`**, fix every error, then `render`.

A story that lands in more than one slice makes the validator warn: split that issue so each slice has its own story
before phase planning.

## Rule check (what `check` enforces)

| Rule | Message starts with |
|---|---|
| Every slice has a demo line | `demo_line` |
| No slice depends on a slice in its own phase | `slice X depends on slice Y in the same phase` |
| A slice's phase is exactly 1 + its latest dependency's phase. The phase count is the longest chain of dependent slices, not a calendar or an estimate | `slice X is in phase N but its dependencies only require phase M` |
| The number of phases equals that longest chain | `longest chain of dependent slices is` |
| No dependency points forward, to an unknown slice, or in a cycle | `later phase`, `unknown slice`, `cycle` |
| Every story of the epic is in some slice, and slices hold only the epic's stories | `story #N is not in any slice` |
| Demos are numbered 1..N, once each, in phase order | `demos must be numbered in phase order` |
| Phases are numbered 1..M, each has at least one slice and a "working at end" line | `phases must be numbered` |
| With `--epic-stories`, the map and the epic issue list the same stories | `the epic issue does not list` |
| The generated `.svg` and `.md` are current | `is not what the data file renders to` |
| Each `shared_contract` entry has a unique canonical name, required fields, and only known slice ids | `shared_contract` |

## Parallel-build naming consistency
<!-- rule-owner: agent -->
<!-- rule-for: flow, archie, cody, rev -->

When an epic map splits work into two or more slices that can run at the same time and later meet at a Merge row,
every shared setting, variable, config key, schema field, API contract, or Terraform input/output that crosses
those slices is pinned to **one identical name** before the parallel workers start. The exact spelling matters
less than guaranteeing that parallel workers cannot invent divergent names for the same concept and fail at merge.

1. **Pin shared names before parallel fan-out.** In a repo that uses epic-map YAML, write those names in
   `shared_contract` inside `docs/epic-maps/epic-<number>.yaml` before any parallel slice starts. Each entry has a
   unique `name`, a `kind`, a short `about` line, and the `slices` that must use that spelling. Omit the key, or
   leave the list empty, when nothing is shared. The renderer then omits the table.
2. **Consistency over bike-shedding.** If the codebase already has a name for the concept, reuse it. If a new
   shared name is needed, pick one clear canonical name once and treat it as binding across every parallel slice.
3. **Enforcement.** Validators (`cli.ts check`), slice prompts, and PR reviews verify that parallel slice PRs match
   the pinned names verbatim before Merge-row integration begins. `check` catches a malformed `shared_contract`, a
   duplicate name, or an unknown slice id locally and in CI, with no scraping of issue comments.
4. **Fallback.** A repo that does not yet use `docs/epic-maps/epic-<number>.yaml` keeps a single updating table
   directly in the Epic GitHub issue body. The table is never scattered across issue comments.

## Showing it on the epic issue
<!-- rule-for: flow, archie -->

On a factory Flo saves the map through a pull request, reviewed like any other (`flow_ops_save_map`):

- An intent map (`epic-map-v3`) after the team approved it in the Product Portal, at `docs/epic-maps/epic-<number>.json`.
  Her tool reads the approved map there by its ids and writes the ids on the epic. Archie does not hand it over on GitHub.
- An `epic-map-v1` as Archie hands it over on the epic (`plan_ops_hand_over_map`), at `docs/epic-maps/epic-<number>.yaml`.

After the merge she shows it with `flow_ops_show_map`: a comment with the table, a diagram that GitHub draws, and a link to
the file at that commit. No SVG or table is committed there. For an `epic-map-v1` the same tool keeps the label true and
takes an approval of an earlier version off.

Elsewhere Flo posts one comment on the epic issue that embeds the picture and links the table:

```markdown
![Epic map](https://github.com/<org>/<repo>/blob/<commit>/docs/epic-maps/epic-<number>.svg?raw=true)
[Table and text version](https://github.com/<org>/<repo>/blob/<commit>/docs/epic-maps/epic-<number>.md)
```

The links use the **commit** the map was proposed at, so the version the product team approved never changes under
them. Flo also sets the label `epic-map:proposed`.

## Approval gate
<!-- rule-owner: dale -->
<!-- rule-for: flow, archie -->

```mermaid
flowchart LR
  P["epic-map:proposed"] -- "a human on the product team<br/>applies the label" --> A["epic-map:approved"]
  A -- "map changed<br/>(new version on main)" --> P
  A --> R["Stories can be Ready"]
  P --> N["Stories are not Ready"]
```

- An intent map (`epic-map-v3`) approved on its page in the Product Portal needs no label: that approval is the one that
  counts ([definition-of-ready.md](definition-of-ready.md#the-epic-gate); decided by Dale Sackrider, December 28, 2026).
  The rest of this section is about maps approved on GitHub.
- The epic issue carries exactly one of `epic-map:proposed` or `epic-map:approved`.
- **Only a human approves**: the person who applies `epic-map:approved` must hold a role that signs the product lens
  in the product's `dor.signers`. Flo reverts the label if an agent identity, or someone without that role, applies it.
  Agents never approve a map.
- When the label is applied Flo comments the record: map version, commit, approver.
- **A change after approval needs re-approval.** Any change to the data file on the default branch bumps its `version`;
  Flo then sets the label back to `epic-map:proposed` and re-checks the epic's stories. A story is Ready only while
  the label is approved **and** the approved version equals the map's current version, so every story of that epic
  loses Ready until the product team approves again. Work already merged is not undone; no new story is assigned
  until the map is approved again.
- Stories are never planned into a phase unless they are Ready, so this gate sits in front of phase planning
  ([definition-of-ready.md](definition-of-ready.md#the-epic-gate)).
- **Review before approval.** When the epic passes the rest of its readiness check, Flo asks Rev for a two-pass
  review of the epic text ([quality-dial.md](quality-dial.md#epic-review)). Surviving blockers and bugs go back to
  Archie. A clean review passes the epic to the team. The team is asked to approve only after that clean review.

## Worked example
<!-- rule-for: none -->

[`templates/examples/epic-map-986.yaml`](templates/examples/epic-map-986.yaml) is a real epic: 8 stories become
**10 slices in 4 phases**, and 4 is the longest chain of dependent slices, not a time box. Three stories were split because each half can be demoed alone. Its generated output:

![Epic map example](templates/examples/epic-map-986.svg)

The table version, with the Mermaid fallback, is [epic-map-986.md](templates/examples/epic-map-986.md). The test
suite renders the data file and compares it byte for byte with the committed SVG and Markdown (a golden test), so
the picture cannot drift from the data. A smaller example used by the Definition of Ready tests is
[epic-map-40.yaml](templates/examples/epic-map-40.yaml).
