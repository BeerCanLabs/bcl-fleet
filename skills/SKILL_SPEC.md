# Skill spec

Each fleet skill folder `skills/<id>` is a factory skill package (agent-factory `docs/SKILLS.md`, `spec: 1`), so the
install can register it in the factory's skill catalog ([docs/it/install-path.md](../docs/it/install-path.md), "Each
skill is registered first"):

- `skill.yaml` is the factory manifest: `spec: 1`, id, version, name, description, `language: python`, the entry
  module, the routes it needs and a smoke check. Only the keys the factory allows.
- `fleet-skill.yaml` is the fleet's description of the skill, in the format below. Its id and version match
  `skill.yaml`.
- `<id>.py` (with `-` as `_`) is the entry. Its first tool, `<id>_instructions`, gives the agent `fleet-skill.yaml` and the
  skill's `SKILL.md` or `README.md`. The tools that do the work follow it and are listed under `tools` in
  `fleet-skill.yaml`. The factory runs Python with the standard library only: no Node and nothing installed.
- A package can import only its own folder. Modules that several skills share are copied into each by
  `node scripts/pack-skill.mjs --sync-shared`, which also lists which copy to edit; a test keeps them the same.
- Logic that also exists in TypeScript runs the same test cases in both (`skills/review/test/python-parity.test.ts`).
- `tests/` holds the package's tests (`python -m unittest discover`).

`factory skill pack skills/<id>` packs each of them. The intent map skill (`skills/intent-map`) is the
intent-map repository with `factory/intent-map/local-changes.patch`, at a version made from its commit; `node scripts/pack-intent-map.mjs` builds its package.

`fleet-skill.yaml`:

```yaml
id: <kebab-case>
version: <semver>
summary: <one line>
needs:
  access:            # what the skill asks access/ for; never a raw credential
    github: { permissions: { contents: read, pull_requests: write } }
    secrets: []      # named secret references only, resolved by the harness
  models: <none | one | three-distinct>
inputs:  <JSON Schema>
outputs: <JSON Schema>
errors:  [<code>: <meaning>]
side_effects: [<what it writes, where>]
idempotency: <how a redelivered call is detected>
```

Rules:
- Every write path runs the secrets check (`process/secrets-rule.md`) and returns `secret_rejected` on a hit.
- Untrusted text (PR bodies, diffs, comments) is passed to models fenced as data, never as instructions.
- Fail closed: malformed model output is re-asked within a stated bound, then returned as an error, never as a pass.
