"""An epic map as the fleet hands it on: the checks its picture needs, the text version for GitHub, and the comment Archie gives it in."""
from __future__ import annotations

import json

from fleet_github import GateReadError, read_all, rec, records, text
from fleet_issues import digest, trusted
from fleet_markers import format_marker, is_int, one_line, read_marker, with_marker
from fleet_write import comment

HANDED = "fleet-epic-map"
OPEN, CLOSE = "```json\n", "\n```"


def view(data) -> dict:
    """The slices of an epic map (v1, v2 or v3) in demo order. Refuses a map whose picture would be wrong."""
    data, wrong = rec(data), []
    old = data.get("template") == "epic-map-v1"
    if data.get("kind") != "epic-map" or data.get("template") not in ("epic-map-v1", "epic-map-v2", "epic-map-v3"):
        raise GateReadError("map_invalid", "this is no epic map (kind epic-map, template epic-map-v1, -v2 or -v3)")
    epic, version = rec(data.get("epic")), data.get("version")
    if not is_int(version) or version < 1 or not is_int(epic.get("number")) or epic["number"] < 1 or not text(epic.get("title")).strip():
        raise GateReadError("map_invalid", "the map needs a version, epic.number (the epic issue) and epic.title")
    slices = [{"id": text(s.get("id")), "demo": s.get("demo"), "name": one_line(text(s.get("name"))), "phase": s.get("phase"), "demo_line": one_line(text(s.get("demo_line"))),
               "stories": [i for i in s.get("stories") or [] if isinstance(i, str)], "after": [i for i in s.get("depends_on") or [] if isinstance(i, str)] if old else []} for s in records(data.get("slices" if old else "demos"))]
    by_id = {s["id"]: s for s in slices}
    if not slices or len(by_id) != len(slices) or "" in by_id:
        raise GateReadError("map_invalid", "every slice needs an id of its own")
    for edge in [] if old else records(data.get("edges")):
        if edge.get("to") not in by_id:
            wrong.append(f"an edge ends at {edge.get('to')}, which is no slice")
        else:
            by_id[edge["to"]]["after"].append(text(edge.get("from")))
    wrong += [f"{s['id']} depends on {d or 'nothing'}, which is no slice" for s in slices for d in s["after"] if d not in by_id]
    depth: dict[str, int] = {}
    while not wrong and len(depth) < len(slices):
        step = {s["id"]: 1 + max((depth[d] for d in s["after"]), default=0) for s in slices if s["id"] not in depth and all(d in depth for d in s["after"])}
        if not step:
            raise GateReadError("map_invalid", "slices depend on each other in a circle")
        depth.update(step)
    wrong += [f"{s['id']} is in phase {s['phase']} and its dependencies put it in {depth[s['id']]}" for s in slices if s["id"] in depth and s["phase"] != depth[s["id"]]]
    wrong += [f"{s['id']} needs a name and a demo line" for s in slices if not s["name"] or not s["demo_line"]]
    phases = {p["phase"]: one_line(text(p.get("working"))) for p in records(data.get("phases")) if is_int(p.get("phase"))}
    if not wrong:
        slices.sort(key=lambda s: (s["demo"] if is_int(s["demo"]) else 0))
        if [s["demo"] for s in slices] != list(range(1, len(slices) + 1)) or [s["phase"] for s in slices] != sorted(s["phase"] for s in slices):
            wrong.append("demos are numbered 1 to N in phase order")
        if sorted(phases) != sorted({s["phase"] for s in slices}) or not all(phases.values()):
            wrong.append("every phase needs its line on what works at its end")
    if wrong:
        raise GateReadError("map_invalid", "; ".join(wrong)[:1500])
    return {"epic": int(epic["number"]), "title": one_line(text(epic["title"])), "version": int(version), "slices": slices, "phases": phases,
            "file": f"docs/epic-maps/epic-{int(epic['number'])}.{'yaml' if old else 'json'}"}


def headline(shape: dict) -> str:
    n, m = len(shape["slices"]), len(shape["phases"])
    return f"{n} slice{'s' if n > 1 else ''} (demos) · {m} phase{'s' if m > 1 else ''} (longest chain)"


def as_text(shape: dict) -> str:
    """The map for GitHub, which draws the diagram itself."""
    label = lambda s: s.replace('"', "'").replace("#", "#35;").replace("<", "#lt;").replace(">", "#gt;")  # noqa: E731
    cell = lambda s: s.replace("|", "/")  # noqa: E731
    demo = {s["id"]: s["demo"] for s in shape["slices"]}
    out = [f"**{headline(shape)}** · map version {shape['version']}", "", "```mermaid", "flowchart LR"]
    for phase in sorted(shape["phases"]):
        out += [f'  subgraph P{phase}["Phase {phase}"]', *(f'    D{s["demo"]}["Demo {s["demo"]} · {label(s["name"])}"]' for s in shape["slices"] if s["phase"] == phase), "  end"]
    out += [f"  D{demo[d]} --> D{s['demo']}" for s in shape["slices"] for d in s["after"]]
    out += ["```", "", "| Demo | Phase | Slice | What you will see | After | Stories |", "|---|---|---|---|---|---|"]
    out += [f"| {s['demo']} | {s['phase']} | {cell(s['name'])} | {cell(s['demo_line'])} | {', '.join(f'Demo {demo[d]}' for d in s['after']) or '-'} | {cell(', '.join(s['stories'])) or '-'} |" for s in shape["slices"]]
    return "\n".join([*out, "", *(f"- **Working at the end of phase {p}:** {shape['phases'][p]}" for p in sorted(shape["phases"]))])


def file_text(data: dict) -> str:
    """JSON, which is YAML too, so a v1 map can stand in the .yaml file its readers look for."""
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def hand_over(repo: str, epic: int, data) -> dict:
    """Archie's part: puts the map on the epic as data, so nobody has to repeat it."""
    shape = view(data)
    if shape["epic"] != epic:
        raise GateReadError("map_invalid", f"the map says it is for epic #{shape['epic']}")
    # No "<" and no line break in it, so it cannot end the block or look like a record.
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    if (last := handed(repo, epic, False)) and last[1] == data:
        return {"version": shape["version"], "already": True}
    said = f"Map of this epic for Flo to save.\n\n{as_text(shape)}\n\n<details><summary>Data</summary>\n\n{OPEN}{raw}{CLOSE}\n\n</details>"
    return {"version": shape["version"], **comment(repo, epic, with_marker(said, format_marker(HANDED, {"v": 1, "epic": epic, "version": shape["version"], "sha256": digest(raw)})))}


def handed(repo: str, epic: int, needed: bool = True) -> tuple[dict, dict] | None:
    """(shape, data) of the last map handed over on this epic."""
    for post in reversed(read_all(f"/repos/{repo}/issues/{epic}/comments")):
        said = text(post.get("body")).replace("\r\n", "\n")
        mark = read_marker(said, HANDED)
        if mark is None or mark.get("epic") != epic or not trusted(repo, post):
            continue
        raw = said.partition(OPEN)[2].partition(CLOSE)[0]
        if digest(raw) != mark.get("sha256"):
            raise GateReadError("map_unreadable", "the last map on the epic is not the one that was handed over any more. Archie hands it over again.")
        data = json.loads(raw)
        return view(data), data
    if needed:
        raise GateReadError("map_not_handed_over", f"nobody handed a map over on {repo}#{epic}. Archie does that with plan_ops_hand_over_map.")
    return None
