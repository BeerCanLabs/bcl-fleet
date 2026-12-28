"""Flo's writes around the plan: the epic map, the phase issue, the board, and the Ready check of the Product Portal."""
from __future__ import annotations

import base64
import json
import re

import epic_maps
import fleet_portal
from fleet_github import GateReadError, read, read_all, read_file, rec, records, segment, text
from fleet_issues import checked, digest, label_given_by_person, labels_of, read_issue, save, set_label, trusted
from fleet_markers import escape_comments, format_marker, is_int, read_marker, with_marker
from fleet_write import WriteLost, comment, send

PROPOSED, APPROVED, SHOWN = "epic-map:proposed", "epic-map:approved", "fleet-epic-map-shown"
#: The five states (process/work-online.md) and the column each has when the adopter named no other.
COLUMNS = {"not_ready": "Backlog", "ready": "Ready", "in_progress": "In progress", "in_review": "In review", "done": "Done"}
BOARD = "query($o:String!,$n:Int!){organization(login:$o){projectV2(number:$n){id field(name:\"Status\"){... on ProjectV2SingleSelectField{id options{id name}}}}}}"
CARD = ("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){id projectItems(first:50){nodes{id project{id} "
        "fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}")
ADD = "mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}"
MOVE = "mutation($p:ID!,$i:ID!,$f:ID!,$v:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$v}}){projectV2Item{id}}}"
PRODUCT_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")


# --- the map ------------------------------------------------------------------------------------------------------

def _default(repo: str) -> str:
    return text(rec(read(f"/repos/{repo}")).get("default_branch"))


def _map_files(repo: str, epic: int, ref: str) -> tuple[str, str] | None:
    """(path, text) of the epic's map at a branch."""
    for path in (f"docs/epic-maps/epic-{epic}.json", f"docs/epic-maps/epic-{epic}.yaml"):
        said = read_file(f"/repos/{repo}/contents/{path}?ref={segment(ref)}")
        if said is not None:
            return path, said
    return None


def _as_data(said: str) -> dict | None:
    """The data of a map file. None for YAML that is not also JSON: a skill has no reader for that."""
    try:
        return rec(json.loads(said)) or None
    except ValueError:
        return None


def _done(write, good: tuple[int, ...], what: str) -> dict:
    try:
        status, made = write()
    except WriteLost as err:
        raise GateReadError("map_not_saved", f"{err} for {what}. Call this again; it goes on where it stopped.") from None
    if status not in good:
        raise GateReadError("map_not_saved", f"GitHub answered {status} for {what}.")
    return made


def save_map(repo, epic, data=None) -> dict:
    """Puts the map on a branch with a pull request, which Rev reviews and the merge gate decides like any other."""
    repo, epic = checked(repo, epic)
    shape, data = (epic_maps.view(data), data) if data is not None else epic_maps.handed(repo, epic)
    if shape["epic"] != epic:
        raise GateReadError("map_invalid", f"the map says it is for epic #{shape['epic']}")
    default = _default(repo)
    there = _map_files(repo, epic, default)
    if there:
        was = _as_data(there[1])
        if was == data:
            return {"saved": True, "already": True, "version": shape["version"], "path": there[0]}
        if there[0] != shape["file"]:
            raise GateReadError("map_invalid", f"the map of this epic is in {there[0]}, so the new version keeps that format")
        if was and is_int(was.get("version")) and was["version"] >= shape["version"]:
            raise GateReadError("map_version_not_raised", f"version {was['version']} is on {default} already; a changed map needs a higher one")
    start = f"fleet/epic-map-{epic}-v"
    mine = [p for p in read_all(f"/repos/{repo}/pulls") if text(rec(p.get("head")).get("ref")).startswith(start) and rec(rec(p.get("head")).get("repo")).get("full_name") == repo and trusted(repo, p)]
    branch = text(rec(mine[0]["head"]).get("ref")) if mine else f"{start}{shape['version']}"
    if not mine and read(f"/repos/{repo}/git/ref/heads/{segment(branch)}", (404,)) is None:
        head = text(rec(rec(read(f"/repos/{repo}/git/ref/heads/{segment(default)}")).get("object")).get("sha"))
        _done(lambda: send("POST", f"/repos/{repo}/git/refs", {"ref": f"refs/heads/{branch}", "sha": head}), (201,), "the branch of the map")
    file, wanted = rec(read(f"/repos/{repo}/contents/{shape['file']}?ref={segment(branch)}", (404,))), epic_maps.file_text(data)
    old = base64.b64decode(text(file.get("content"))).decode("utf-8", errors="replace") if file else None
    if old != wanted:
        body = {"message": f"Epic map of #{epic}, version {shape['version']}", "content": base64.b64encode(wanted.encode("utf-8")).decode("ascii"), "branch": branch, **({"sha": file["sha"]} if file else {})}
        if shape["file"].endswith(".json"):
            _done(lambda: send("PUT", f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.json", body), (200, 201), "the map's file")
        else:
            _done(lambda: send("PUT", f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.yaml", body), (200, 201), "the map's file")
    if mine:
        return {"saved": False, "pr": mine[0].get("number"), "branch": branch, "version": shape["version"], "path": shape["file"]}
    said = escape_comments(f"The map of epic #{epic}, version {shape['version']}. It is data only; nothing is built from it before the product team approves it.\n\n{epic_maps.as_text(shape)}")
    made = _done(lambda: send("POST", f"/repos/{repo}/pulls", {"title": f"Epic map of #{epic}, version {shape['version']}", "head": branch, "base": default, "body": said}), (201,), "the map's pull request")
    return {"saved": False, "pr": made.get("number"), "branch": branch, "version": shape["version"], "path": shape["file"]}


def show_map(repo, epic, take_back=None) -> dict:
    """Shows the map that is on the default branch, and keeps the label true: approved counts for the version that was shown."""
    repo, epic = checked(repo, epic)
    default = _default(repo)
    there = _map_files(repo, epic, default)
    if there is None:
        raise GateReadError("map_not_on_default_branch", f"{default} has no map for epic #{epic}; save it with flow_ops_save_map and merge its pull request first")
    path, said = there
    sha, data = digest(said), _as_data(said)
    shape = epic_maps.view(data) if data else None
    labels = labels_of(read_issue(repo, epic))
    marks = [m for c in read_all(f"/repos/{repo}/issues/{epic}/comments") if (m := read_marker(text(c.get("body")), SHOWN)) and m.get("epic") == epic and trusted(repo, c)]
    same = bool(marks) and marks[-1].get("sha256") == sha
    out: dict = {"path": path, **({"version": shape["version"], "slices": shape["slices"]} if shape else {}), "posted": False}
    if APPROVED in labels and (not same or take_back is True or not label_given_by_person(repo, epic, APPROVED)):
        set_label(repo, epic, APPROVED, False)
        labels.remove(APPROVED)
        out["approval_taken_back"] = True
    if not same:
        commit = text(rec((records(read(f"/repos/{repo}/commits?path={path}&sha={segment(default)}&per_page=1")) or [{}])[0]).get("sha"))
        link = f"[The map's file at this commit](https://github.com/{repo}/blob/{commit}/{path})"
        out.update(posted=True, commit=commit, **comment(repo, epic, with_marker(f"The epic map is ready for the product team. {link}\n\n{epic_maps.as_text(shape) if shape else ''}".rstrip(),
                                                                               format_marker(SHOWN, {"v": 1, "epic": epic, "sha256": sha, "commit": commit}))))
    if APPROVED not in labels:
        set_label(repo, epic, PROPOSED, True)
    elif PROPOSED in labels:
        set_label(repo, epic, PROPOSED, False)
    return {**out, "label": APPROVED if APPROVED in labels else PROPOSED}


# --- the phase issue ----------------------------------------------------------------------------------------------

def save_phase(repo, epic, phase, title, said, replaces=None, close=None) -> dict:
    repo, epic = checked(repo, epic)
    if not is_int(phase) or phase < 1:
        raise GateReadError("input_invalid", "phase is the number of a phase on the epic's map")
    return save(repo, "phase", "fleet-phase", {"epic": epic, "phase": int(phase)}, title, said, replaces, close is True)


# --- the board ----------------------------------------------------------------------------------------------------

def _graphql(org: str, query: str, variables: dict) -> dict:
    try:
        status, body = send("POST", "/graphql", {"query": query, "variables": variables}, org)
    except WriteLost as err:
        raise GateReadError("board_failed", f"{err}. Call this again.") from None
    if status != 200 or body.get("errors"):
        raise GateReadError("board_failed", f"GitHub did not take the board request (status {status}). Flo's GitHub App needs organization projects: write in {org}.")
    return rec(body.get("data"))


def _board(repo: str) -> tuple[str, int]:
    """The product's board: backlog.project in sdlc.yaml on the default branch."""
    said = read_file(f"/repos/{repo}/contents/sdlc.yaml?ref={segment(_default(repo))}") or ""
    block = re.search(r"(?m)^backlog:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n?|[ \t]*\n)+)", said)
    named = re.search(r"(?m)^[ \t]+project:[ \t]*['\"]?([A-Za-z0-9-]+)/projects/(\d+)['\"]?[ \t]*(?:#.*)?$", block.group(1)) if block else None
    if named is None:
        raise GateReadError("board_not_found", f"sdlc.yaml of {repo} names no board (backlog.project: org/projects/number)")
    return named.group(1), int(named.group(2))


def set_card(repo, number, state, column=None) -> dict:
    repo, number = checked(repo, number)
    if state not in COLUMNS or not (column is None or isinstance(column, str)):
        raise GateReadError("status_unknown", f"state is one of {', '.join(COLUMNS)}")
    read_issue(repo, number)
    org, project = _board(repo)
    board = rec(rec(_graphql(org, BOARD, {"o": org, "n": project}).get("organization")).get("projectV2"))
    field, wanted = rec(board.get("field")), (column or COLUMNS[state]).strip().lower()
    option = next((o for o in records(field.get("options")) if text(o.get("name")).strip().lower() == wanted), None)
    if not board.get("id") or not option:
        names = ", ".join(text(o.get("name")) for o in records(field.get("options")))
        raise GateReadError("status_unknown", f"the board {org}/projects/{project} has no column {column or COLUMNS[state]}. It has: {names or 'none that can be read'}. Give the adopter's name as column.")
    owner, name = repo.split("/", 1)
    issue = rec(rec(_graphql(owner, CARD, {"o": owner, "r": name, "n": number}).get("repository")).get("issue"))
    card = next((c for c in records(rec(issue.get("projectItems")).get("nodes")) if rec(c.get("project")).get("id") == board["id"]), None)
    was = text(rec(rec(card).get("fieldValueByName")).get("name")) or None
    if card and was == option.get("name"):
        return {"number": number, "column": was, "moved": False}
    item = card["id"] if card else rec(rec(_graphql(org, ADD, {"p": board["id"], "c": issue.get("id")}).get("addProjectV2ItemById")).get("item")).get("id")
    _graphql(org, MOVE, {"p": board["id"], "i": item, "f": field.get("id"), "v": option.get("id")})
    return {"number": number, "column": option.get("name"), "was": was, "moved": True}


# --- the Ready check ----------------------------------------------------------------------------------------------

def check_ready(repo, product, stories) -> dict:
    """Gives the Product Portal the texts as they stand on GitHub and returns what it decided."""
    if not isinstance(product, str) or not PRODUCT_ID.fullmatch(product) or not isinstance(stories, list) or not 0 < len(stories) <= 20:
        raise GateReadError("input_invalid", "product_id is the product's lowercase id in the portal and stories 1 to 20 issue numbers")
    numbers, epics, default, given = [checked(repo, n)[1] for n in stories], {}, _default(repo), []
    for number in numbers:
        said = text(read_issue(repo, number).get("body"))
        named = re.search(r"(?m)^epic:[ \t]*['\"]?#?(\d{1,9})['\"]?[ \t]*(?:#.*)?\r?$", said)
        epic = int(named.group(1)) if named else 0
        if epic and epic not in epics:
            file = _map_files(repo, epic, default)
            epics[epic] = {"epic": text(read_issue(repo, epic).get("body")), **({"map": file[1]} if file else {})}
        given.append({"markdown": said, **epics.get(epic, {})})
    try:
        status, got = fleet_portal.call("POST", f"/api/products/{product}/ready", {"stories": given})
    except fleet_portal.PortalError as err:
        raise GateReadError(err.error, err.reason) from None
    results = records(rec(got).get("stories"))
    if status != 200 or len(results) != len(numbers):
        raise GateReadError(text(rec(got).get("error")) or "portal_failed", f"The Product Portal answered {status} and checked nothing.")
    return {"stories": [{"story": n, **r, "ready": r.get("ready") is True} for n, r in zip(numbers, results)]}
