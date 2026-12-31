"""Flo's writes around the plan: the epic map, the phase issue, the board, and the Ready check of the Product Portal."""
from __future__ import annotations

import base64
import json
import re

import epic_maps
import fleet_portal
from epic_maps import APPROVED, SHOWN
from fleet_github import GateReadError, read, read_all, read_file, rec, records, segment, text
from fleet_issues import checked, digest, read_issue, save, set_label, trusted
from fleet_markers import escape_comments, format_marker, is_int, with_marker
from fleet_write import WriteLost, comment, send

PROPOSED = "epic-map:proposed"
#: The five states (process/work-online.md) and the column each has when the adopter named no other.
COLUMNS = {"not_ready": "Backlog", "ready": "Ready", "in_progress": "In progress", "in_review": "In review", "done": "Done"}
BOARD = "query($o:String!,$n:Int!){organization(login:$o){projectV2(number:$n){id field(name:\"Status\"){... on ProjectV2SingleSelectField{id options{id name}}}}}}"
CARD = ("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){id projectItems(first:50){nodes{id project{id} "
        "fieldValueByName(name:\"Status\"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}")
ADD = "mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}"
MOVE = "mutation($p:ID!,$i:ID!,$f:ID!,$v:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$v}}){projectV2Item{id}}}"
PRODUCT_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")


# --- the map ------------------------------------------------------------------------------------------------------

def _version(said: str) -> int:
    """The version a map file names; 0 when it cannot be read."""
    data = epic_maps.as_data(said)
    named = re.search(r"(?m)^version:[ \t]*['\"]?(\d{1,9})\b", said) if data is None else None
    return int(data["version"]) if data and str(data.get("version")).isdigit() else int(named.group(1)) if named else 0


def _done(write, good: tuple[int, ...], what: str) -> dict:
    try:
        status, made = write()
    except WriteLost as err:
        raise GateReadError("map_not_saved", f"{err} for {what}. Call this again; it goes on where it stopped.") from None
    if status not in good:
        raise GateReadError("map_not_saved", f"GitHub answered {status} for {what}.")
    return made


def _branch(repo: str, name: str) -> tuple[str, bool]:
    """(a branch no pull request used before, whether it is there). One of a merged pull request has nothing left to merge."""
    for n in range(1, 100):
        branch = name if n == 1 else f"{name}-{n}"
        if read(f"/repos/{repo}/git/ref/heads/{segment(branch)}", (404,)) is None:
            return branch, False
        if not records(read(f"/repos/{repo}/pulls?state=all&per_page=1&head={segment(repo.split('/')[0])}:{segment(branch)}")):
            return branch, True
    raise GateReadError("map_not_saved", f"{repo} has too many branches named {name}. A person has to delete the merged ones.")


def save_map(repo, epic, data=None, part=None, parts=None, product=None, map_id=None) -> dict:
    """Puts the map on a branch with a pull request, which Rev reviews and the merge gate decides like any other."""
    repo, epic = checked(repo, epic)
    ids = epic_maps.portal_ids(product, map_id)
    if ids and data is not None:
        raise GateReadError("input_invalid", "with product_id and map_id leave map out: the tool reads the approved map in the Product Portal itself")
    if ids:
        epic_maps.note_portal(repo, epic, ids)
    if data is not None:
        made = epic_maps.hand_over(repo, epic, data, part or 1, parts or 1)
        if (part or 1) != (parts or 1):
            return {"saved": False, **made}
    shape, data, ids = epic_maps.handed(repo, epic)
    if not ids and shape["file"].endswith(".json") and (known := epic_maps.from_portal(repo, epic)):
        raise GateReadError("epic_unapproved", f"the map of this epic comes from the Product Portal ({known['map']} of the product {known['product']}), and the last one handed over on GitHub was not approved there. Give product_id and map_id of the map that is approved.")
    default = epic_maps.default_branch(repo)
    there = epic_maps.map_file(repo, epic, default)
    if there:
        was = epic_maps.as_data(there[1])
        if was == data:
            return {"saved": True, "already": True, "version": shape["version"], "path": there[0]}
        # The approved map takes the place of whatever is there. It is locked, so nobody can raise its version or give it another format.
        if there[0] != shape["file"] and not ids:
            raise GateReadError("map_invalid", f"the map of this epic is in {there[0]}, so the new version keeps that format")
        if _version(there[1]) >= shape["version"] and not ids:
            raise GateReadError("map_version_not_raised", f"version {_version(there[1])} is on {default} already; a changed map needs a higher one")
    start = f"fleet/epic-map-{epic}-v"
    mine = [p for p in read_all(f"/repos/{repo}/pulls") if text(rec(p.get("head")).get("ref")).startswith(start) and rec(rec(p.get("head")).get("repo")).get("full_name", "").lower() == repo.lower() and trusted(repo, p)]
    branch, there_is = (text(rec(mine[0]["head"]).get("ref")), True) if mine else _branch(repo, f"{start}{shape['version']}{'-' + ids['map'] if ids else ''}")
    if not there_is:
        head = text(rec(rec(read(f"/repos/{repo}/git/ref/heads/{segment(default)}")).get("object")).get("sha"))
        _done(lambda: send("POST", f"/repos/{repo}/git/refs", {"ref": f"refs/heads/{branch}", "sha": head}), (201,), "the branch of the map")
    file, wanted = rec(read(f"/repos/{repo}/contents/{shape['file']}?ref={segment(branch)}", (404,))), epic_maps.file_text(data)
    old = base64.b64decode(text(file.get("content"))).decode("utf-8", errors="replace") if file else None
    if old is not None and old != wanted and not (there and old == there[1]):
        maps, taken_over = epic_maps.known(repo, epic)
        if epic_maps.as_data(old) not in maps and digest(old) not in taken_over:
            if ids:
                raise GateReadError("map_changed_by_someone", f"someone changed {shape['file']} on the branch {branch}, and the approved map cannot take a change. Ask them to undo it there, also when the change is wanted: then Archie draws the changed map in the Product Portal, where it is kept beside the approved one, the team approves it, and you save that one.")
            raise GateReadError("map_changed_by_someone", f"someone changed {shape['file']} on the branch {branch}. Archie reads it there (plan_ops_read_file with branch), takes the change over, and hands the map over again with a higher version and replaces_sha256.")
    if old != wanted:
        body = {"message": f"Epic map of #{epic}, version {shape['version']}", "content": base64.b64encode(wanted.encode("utf-8")).decode("ascii"), "branch": branch, **({"sha": file["sha"]} if file else {})}
        if shape["file"].endswith(".json"):
            _done(lambda: send("PUT", f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.json", body), (200, 201), "the map's file")
        else:
            _done(lambda: send("PUT", f"/repos/{repo}/contents/docs/epic-maps/epic-{epic}.yaml", body), (200, 201), "the map's file")
    title = f"Epic map of #{epic}, version {shape['version']}"
    said = escape_comments(f"The map of epic #{epic}, version {shape['version']}. It is data only; nothing is built from it before the product team approves it.\n\n{epic_maps.as_text(shape)}")
    if mine:
        ours = text(mine[0].get("title")).startswith(f"Epic map of #{epic}, version ")  # a title someone else gave stays
        if old != wanted or (ours and mine[0].get("title") != title):
            _done(lambda: send("PATCH", f"/repos/{repo}/pulls/{int(mine[0]['number'])}", {"body": said, **({"title": title} if ours else {})}), (200,), "the text of the map's pull request")
        made = mine[0]
    else:
        made = _done(lambda: send("POST", f"/repos/{repo}/pulls", {"title": title, "head": branch, "base": default, "body": said}), (201,), "the map's pull request")
    return {"saved": False, "pr": made.get("number"), "opened": not mine, "branch": branch, "version": shape["version"], "path": shape["file"]}


def show_map(repo, epic, take_back=None) -> dict:
    """Shows the map that is on the default branch. A new-format map (.json) is approved in the Product Portal alone, so no label is touched
    for it. For an old one it keeps the label true: approved counts for the version that was shown."""
    repo, epic = checked(repo, epic)
    default = epic_maps.default_branch(repo)
    there = epic_maps.map_file(repo, epic, default)
    if there is None:
        raise GateReadError("map_not_on_default_branch", f"{default} has no map for epic #{epic}; save it with flow_ops_save_map and merge its pull request first")
    path, said = there
    sha, data = digest(said), epic_maps.as_data(said)
    shape = epic_maps.view(data, epic) if data else None
    in_portal = path.endswith(".json")
    out: dict = {"path": path, "posted": False, "approved_in": "portal" if in_portal else "label"}

    def settle(force: bool = False) -> bool:
        """Takes an approval off that is not for this map. True when a valid one stands."""
        if in_portal:
            return False
        if not force and epic_maps.approved(repo, epic, said):
            return True
        if set_label(repo, epic, APPROVED, False):
            out["approval_taken_back"] = True
        return False

    valid = settle(take_back is True)
    if epic_maps.shown(repo, epic)[0] != sha:
        latest = rec((records(read(f"/repos/{repo}/commits?path={path}&sha={segment(default)}&per_page=1")) or [{}])[0])
        commit = text(latest.get("sha"))
        page = text(latest.get("html_url")).removesuffix(f"/commit/{commit}")  # the repository's own page, as GitHub names it
        where = f"[its file at this commit]({page}/blob/{commit}/{path})" if page and commit else f"`{path}`"
        how = "on its page in the Product Portal (one that has no page there has to be drawn there first)" if in_portal else f"with the label `{APPROVED}`"
        ids = epic_maps.from_portal(repo, epic) if in_portal else None
        if ids and epic_maps.same_map(epic_maps.approved_map(ids), data):
            asks = f"The team approved it in the Product Portal as `{ids['map']}`, so nobody has to approve it again."
        else:
            asks = f"When Rev's review of the epic is clean, a person of the product team approves the map {how}. An approval counts for this version only."
        words = f"The epic map on {default}: {where}. {asks}\n\n{epic_maps.as_text(shape) if shape else ''}"
        out.update(posted=True, commit=commit, **comment(repo, epic, with_marker(words.rstrip(), format_marker(SHOWN, {"v": 1, "epic": epic, "sha256": sha, "commit": commit}))))
        valid = settle()  # one that came while this was posted is for the map before
    if not in_portal:
        set_label(repo, epic, PROPOSED, not valid)
        out["label"] = APPROVED if valid else PROPOSED
    if shape:
        out["version"] = shape["version"]
        slices = [{k: s[k] for k in ("id", "demo", "name", "phase", "demo_line", "stories", "after")} for s in shape["slices"]]
        fits = len(json.dumps(slices, ensure_ascii=False)) < 15_000
        out["slices"] = slices if fits else [{k: s[k] for k in ("id", "demo", "phase", "stories", "after")} for s in slices]
    return out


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
    said = read_file(f"/repos/{repo}/contents/sdlc.yaml?ref={segment(epic_maps.default_branch(repo))}") or ""
    said = "\n".join(line for line in said.splitlines() if not line.startswith("#"))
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
    numbers, epics, default, given = [checked(repo, n)[1] for n in stories], {}, epic_maps.default_branch(repo), []
    for number in numbers:
        said = text(read_issue(repo, number).get("body"))
        named = re.search(r"(?m)^epic:[ \t]*['\"]?#?(\d{1,9})['\"]?[ \t]*(?:#.*)?\r?$", said)
        epic = int(named.group(1)) if named else 0
        if epic and epic not in epics:
            try:
                file = epic_maps.map_file(repo, epic, default)
                # Also a map the portal knows: it has to be the one that was approved there, and not a later one.
                epics[epic] = {"epic": text(read_issue(repo, epic).get("body")), **({"map": file[1]} if file else {})}
            except GateReadError as err:
                if err.error != "input_invalid" and " 404 " not in err.reason:
                    raise
                epics[epic] = {}  # no such epic: the portal says so for this story, and the others are checked all the same
        given.append({"markdown": said, **epics.get(epic, {})})
    results: list[dict] = []
    while len(results) < len(given):
        # Every story brings its epic's text and map along, and the portal takes 512,000 bytes in one request.
        share, size = [], 0
        for one in given[len(results):]:
            size += len(json.dumps(one))
            if share and size > 400_000:
                break
            share.append(one)
        try:
            status, got = fleet_portal.call("POST", f"/api/products/{product}/ready", {"stories": share})
        except fleet_portal.PortalError as err:
            raise GateReadError(err.error, err.reason) from None
        said = records(rec(got).get("stories"))
        if status != 200 or len(said) != len(share):
            raise GateReadError(text(rec(got).get("error")) or "portal_failed", f"The Product Portal answered {status} and checked nothing.")
        results += said
    return {"stories": [_brief(n, r, 15_000 // len(numbers)) for n, r in zip(numbers, results)]}


def _brief(number: int, result: dict, room: int) -> dict:
    """What the portal said on one story, within its share of an answer. The factory cuts a longer one without saying so."""
    said = [i for k in ("errors", "unverified") for i in result.get(k) or [] if isinstance(i, str)]
    out: dict = {"story": number, "ready": result.get("ready") is True, "errors": []}
    for n, one in enumerate(said):
        if len(json.dumps([*out["errors"], one[:400]], ensure_ascii=False)) > room - 100:
            return {**out, "errors_left_out": len(said) - n}
        out["errors"].append(one[:400])
    return out
