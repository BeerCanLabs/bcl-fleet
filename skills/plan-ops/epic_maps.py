"""An epic map as the fleet hands it on: the checks its picture needs, the text version for GitHub, and the comment Archie gives it in."""
from __future__ import annotations

import json
import re

import fleet_portal
from fleet_github import GateReadError, may_write, read, read_all, read_file, rec, records, segment, text
from fleet_issues import digest, labels_of, last_labelled, read_issue, trusted
from fleet_markers import format_marker, is_int, one_line, read_marker, with_marker
from fleet_write import comment

HANDED, SHOWN = "fleet-epic-map", "fleet-epic-map-shown"
APPROVED = "epic-map:approved"
OPEN, CLOSE = "```json\n", "\n```"
PORTAL_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")


def view(data, number=None) -> dict:
    """`number`: the epic issue, for a map that does not name it. The slices of an epic map (v1, v2 or v3) in demo order. Refuses a map whose picture would be wrong."""
    data, wrong = rec(data), []
    old = data.get("template") == "epic-map-v1"
    if data.get("kind") != "epic-map" or data.get("template") not in ("epic-map-v1", "epic-map-v2", "epic-map-v3"):
        raise GateReadError("map_invalid", "this is no epic map (kind epic-map, template epic-map-v1, -v2 or -v3)")
    epic, version = {**({"number": number} if number else {}), **rec(data.get("epic"))}, data.get("version")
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


#: What a map lists, joined when it comes in parts.
LISTS = ("stories", "related", "phases", "slices", "shared_contract", "lanes", "demos", "edges")


def _join(parts: list[dict]) -> dict:
    whole = {k: v for part in reversed(parts) for k, v in part.items() if k not in LISTS}
    return {**whole, **{k: [i for part in parts for i in part.get(k) or []] for k in LISTS if any(k in part for part in parts)}}


def hand_over(repo: str, epic: int, data, part=1, parts=1, replaces=None, portal=None) -> dict:
    """Puts the map on the epic as data, so nobody has to repeat it. The factory takes 20,000 characters in a call, so a long map comes in
    parts: each has kind, template, version and epic, and a share of the lists. The whole is checked with the last. `replaces`
    names a file on the map's branch, by its sha256, whose changes this map has taken over. `portal`: the ids of a map that was approved
    in the Product Portal. It cannot be changed any more, so its number and its version are taken as they are."""
    data = rec(data)
    if not is_int(part) or not is_int(parts) or not 1 <= part <= parts <= 20:
        raise GateReadError("input_invalid", "part and parts are whole numbers, 1 to 20")
    if not (replaces is None or (isinstance(replaces, str) and re.fullmatch(r"[0-9a-f]{64}", replaces))):
        raise GateReadError("input_invalid", "replaces_sha256 is the text_sha256 of the file that was read")
    part, parts, version = int(part), int(parts), data.get("version")
    if not is_int(version) or not (portal or rec(data.get("epic")).get("number", epic) == epic):
        raise GateReadError("map_invalid", f"every part needs a version, and epic.number is {epic} where it is given")
    newest = max((m["version"] for m, _ in _posted(repo, epic) if is_int(m.get("version"))), default=0)
    if version < newest and not portal:
        raise GateReadError("map_version_not_raised", f"version {newest} was handed over already, so this one is older")
    said = f"Part {part} of {parts} of the map of this epic."
    if part == parts:
        whole = _join([*_earlier(repo, epic, version, parts, None), data]) if parts > 1 else data
        shape = _shape(whole, epic, portal)
        if portal:
            approved_in_portal(portal, whole, "what you gave")
        try:
            if replaces is None and (last := handed(repo, epic, False)) and last[1] == whole and last[2] == portal:
                return {"version": shape["version"], "already": True}
        except GateReadError as err:
            if err.error not in ("map_unreadable", "map_not_handed_over", "map_invalid"):
                raise  # one that is damaged is replaced by this one
        said = f"Map of this epic for Flo to save{', approved in the Product Portal as ' + portal['map'] + ' of the product ' + portal['product'] if portal else ''}.\n\n{as_text(shape)}"
    # No "<" and no line break in it, so it cannot end the block or look like a record.
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    record = {"v": 1, "epic": epic, "version": int(version), "sha256": digest(raw), "part": part, "parts": parts, **({"replaces": replaces} if replaces else {}), **({"portal": portal} if portal else {})}
    if part < parts:
        same = next((m for m, _ in _posted(repo, epic) if (m.get("version"), m.get("part"), m.get("parts")) == (version, part, parts)), {})
        if same.get("sha256") == record["sha256"]:
            return {"version": int(version), "part": part, "parts": parts, "already": True}
    said = f"{said}\n\n<details><summary>Data</summary>\n\n{OPEN}{raw}{CLOSE}\n\n</details>"
    return {"version": int(version), **({"part": part, "parts": parts} if parts > 1 else {}), **comment(repo, epic, with_marker(said, format_marker(HANDED, record)))}


def _shape(data: dict, epic: int, portal) -> dict:
    """A map from the portal was drawn before its epic had an issue, so the epic it is saved for decides and not a number on it."""
    return view({**data, "epic": {**rec(data.get("epic")), "number": epic}} if portal else data, epic)


def _portal(mark: dict) -> dict | None:
    ids = rec(mark.get("portal"))
    return {"product": ids["product"], "map": ids["map"]} if all(isinstance(ids.get(k), str) and PORTAL_ID.fullmatch(ids[k]) for k in ("product", "map")) else None


def _posted(repo: str, epic: int) -> list[tuple[dict, str]]:
    """(record, text) of every map or part of one that was handed over here, newest first."""
    out = []
    for post in reversed(read_all(f"/repos/{repo}/issues/{epic}/comments")):
        said = text(post.get("body")).replace("\r\n", "\n")
        mark = read_marker(said, HANDED)
        if mark is not None and mark.get("epic") == epic and trusted(repo, post):
            out.append((mark, said))
    return out


def _data(mark: dict, said: str) -> dict:
    raw = said.partition(OPEN)[2].partition(CLOSE)[0]
    if digest(raw) != mark.get("sha256"):
        raise GateReadError("map_unreadable", "the last map on the epic is not the one that was handed over any more. It has to be handed over again.")
    return rec(json.loads(raw))


def _earlier(repo: str, epic: int, version: int, parts: int, posted) -> list[dict]:
    """The parts before the last one, each as it was handed over last."""
    posted, out = _posted(repo, epic) if posted is None else posted, []
    for n in range(1, parts):
        one = next((p for p in posted if p[0].get("version") == version and p[0].get("parts") == parts and p[0].get("part") == n), None)
        if one is None:
            raise GateReadError("map_not_handed_over", f"part {n} of {parts} of version {version} is missing")
        out.append(_data(*one))
    return out


def handed(repo: str, epic: int, needed: bool = True) -> tuple[dict, dict, dict | None] | None:
    """(shape, data, its ids in the portal) of the last map handed over on this epic. The ids are there when Flo saved it from the portal."""
    posted = _posted(repo, epic)
    if not posted:
        if needed:
            raise GateReadError("map_not_handed_over", f"nobody handed a map over on {repo}#{epic}. Archie does that with plan_ops_hand_over_map.")
        return None
    mark, said = posted[0]
    parts = mark["parts"] if is_int(mark.get("parts")) else 1
    if parts > 1 and mark.get("part") != parts:
        raise GateReadError("map_not_handed_over", f"the last map on {repo}#{epic} is not complete: part {mark.get('part')} of {parts} came last")
    data = _join([*_earlier(repo, epic, mark.get("version"), parts, posted[1:]), _data(mark, said)]) if parts > 1 else _data(mark, said)
    return _shape(data, epic, _portal(mark)), data, _portal(mark)


def known(repo: str, epic: int) -> tuple[list[dict], set[str]]:
    """(every map that was handed over here, the sha256 of the changed files they took over)."""
    posted, maps = _posted(repo, epic), []
    for n, (mark, said) in enumerate(posted):
        parts = mark["parts"] if is_int(mark.get("parts")) else 1
        if mark.get("part", 1) == parts:
            try:
                maps.append(_join([*_earlier(repo, epic, mark.get("version"), parts, posted[n + 1:]), _data(mark, said)]) if parts > 1 else _data(mark, said))
            except GateReadError:
                continue
    return maps, {text(m.get("replaces")) for m, _ in posted[:1]}


# --- the approval in the Product Portal ---------------------------------------------------------------------------

def portal_ids(product, map_id) -> dict | None:
    if product is None and map_id is None:
        return None
    if not all(isinstance(v, str) and PORTAL_ID.fullmatch(v) for v in (product, map_id)):
        raise GateReadError("input_invalid", "the product's id and the map's id in the portal are given together")
    return {"product": product, "map": map_id}


def from_portal(repo: str, epic: int) -> dict | None:
    """The ids of the map that was saved from the portal last. They only say where to ask; the portal says whether it is approved."""
    return next((ids for mark, _ in _posted(repo, epic) if (ids := _portal(mark))), None)


def as_data(said: str) -> dict | None:
    """The data of a map file. None for YAML that is not also JSON: a skill has no reader for that."""
    try:
        return rec(json.loads(said)) or None
    except (ValueError, RecursionError):
        return None


def _plain(value):
    """As JavaScript writes what a map holds: keys in order of their UTF-16 units and a whole number without its .0."""
    if isinstance(value, dict):
        return {k: _plain(value[k]) for k in sorted(value, key=lambda k: k.encode("utf-16-be", "surrogatepass"))}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return int(value) if isinstance(value, float) and value.is_integer() else value


def agreed_hash(data: dict | None) -> str:
    """The fingerprint of a map without its approval field, as portal/src/quality/ready.ts (agreedContent) makes it. "" when there is none."""
    try:
        return digest(json.dumps(_plain({k: v for k, v in data.items() if k != "approval"}), ensure_ascii=False, separators=(",", ":"))) if data else ""
    except (ValueError, RecursionError):  # also a text that is no UTF-8
        return ""


def approved_in_portal(ids: dict, data: dict | None, what: str) -> None:
    """Raises unless this map is the one the team approved in the Product Portal, as it is there now. Every doubt is a no."""
    product, map_id = ids["product"], ids["map"]
    no = lambda why: GateReadError("epic_unapproved", f"{why.rstrip('.')}.")  # noqa: E731
    try:
        status, got = fleet_portal.call("GET", f"/api/products/{product}/map-approvals/{map_id}")
    except fleet_portal.PortalError as err:
        raise GateReadError(err.error, err.reason) from None
    got = rec(got)
    if status == 404:
        raise no(f"The Product Portal has no map {map_id} of the product {product}. Only a map drawn there can be approved there")
    if status != 200:
        raise no(f"The Product Portal answered {status} on the map {map_id}")
    if got.get("approved") is not True or got.get("map") != map_id or got.get("productId") != product:
        raise no(f"The Product Portal does not say that the map {map_id} is approved: {str(got.get('reason') or 'nobody approved it')[:300]}")
    if not text(got.get("agreedHash")):
        raise no("The Product Portal does not say what was approved (agreedHash). It has to be updated")
    # The content decides, not a number on the map: a map is drawn before its epic has an issue, and issue numbers repeat between repos.
    if agreed_hash(data) != got["agreedHash"]:
        raise no(f"{what} is not the map {map_id} that was approved in the Product Portal: it is another map, or one of the two changed since. Flo saves the approved one with flow_ops_save_map (map, product_id and map_id)")


# --- the map on the default branch, and its approval ----------------------------------------------------------------

def default_branch(repo: str) -> str:
    return text(rec(read(f"/repos/{repo}")).get("default_branch"))


def map_file(repo: str, epic: int, ref: str) -> tuple[str, str] | None:
    """(path, text) of the epic's map at a branch."""
    for path in (f"docs/epic-maps/epic-{epic}.json", f"docs/epic-maps/epic-{epic}.yaml"):
        said = read_file(f"/repos/{repo}/contents/{path}?ref={segment(ref)}")
        if said is not None:
            return path, said
    return None


def shown(repo: str, epic: int) -> tuple[str, str]:
    """(sha256 of the map that was shown on the epic last, when)."""
    marks = [(text(m.get("sha256")), text(c.get("created_at"))) for c in read_all(f"/repos/{repo}/issues/{epic}/comments") if (m := read_marker(text(c.get("body")), SHOWN)) and m.get("epic") == epic and trusted(repo, c)]
    return marks[-1] if marks else ("", "")


def approved(repo: str, epic: int, said: str | None) -> bool:
    """Whether a person who may write approved this very map: the label came after it was shown on the epic."""
    if said is None or APPROVED not in labels_of(read_issue(repo, epic)):
        return False
    sha, at = shown(repo, epic)
    who, when = last_labelled(repo, epic, APPROVED)
    return sha == digest(said) and when > at and who.get("type") == "User" and may_write(repo, text(who.get("login")))
