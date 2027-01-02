"""Factory entry for the fleet's onboard-product skill.

Flo uses it on a factory to onboard a brand-new product: create its repo in the organization, create a Projects v2
board linked to that repo with the configured columns, and commit the sdlc.yaml the Product Portal built. Each tool
calls GitHub through the factory's gatekeeper-egress: `$GITHUB_BASE_URL/...` with `Authorization: Bearer
$FACTORY_RUN_TOKEN`. The egress puts Flo's own GitHub App installation token on the call for the organization the
path names (`/orgs/{org}/...`, `/repos/{org}/...`), or the `X-GitHub-Org` header for GraphQL. The skill never sees a
GitHub token, never prints the run token, and never invents a value the portal did not give it.

In a repo Flo made, commit_sdlc_yaml then adds a starter workflow that reports the check `test`, protects the default
branch with a ruleset and reads it back; it says so when GitHub does not allow one. The ruleset comes last, because it
requires a pull request. Flo's own repos carry a topic with the product's mark, so a later try still knows them.

A repo without that mark is someone else's until a person proves otherwise: every tool that changes a repo stops before
it, unless a new issue there, opened by someone with admin permission on the repo, holds the one-time code the portal
gave out. The tools get only the code's hash. An existing product's repo is registered in the portal only after the same
check by check_repo_access, for which write permission is enough because it changes nothing. A proven repo gets no workflow, and its branch is protected only when a
person said yes to that as well (protect_existing).

Every tool is safe to call again: an existing repo, a board with the same title or an identical sdlc.yaml is returned
as it is. Every tool takes `dryRun` and then calls nothing. Errors are plain JSON: {ok: false, error, status, reason}.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

from fleet_retry import read_again
from fleet_workflows import JOB_FILES

HERE = Path(__file__).resolve().parent
SKILL_ID = "onboard-product"
#: What Flo works from. README.md is for people: it says the same at length, and the factory cuts a result at 20,000
#: characters without saying so.
DOC_FILES = ("fleet-skill.yaml",)
TIMEOUT_SECONDS = 20
#: Waits between tries when a repo GitHub just made (from a template, asynchronously) is not ready yet.
RETRY_DELAYS = (0.5, 1.0, 2.0, 4.0)
SDLC_PATH = "sdlc.yaml"
#: The portal writes this where the board reference goes in sdlc.yaml; the board is not known until it exists.
BOARD_PLACEHOLDER = "__board__"

ORG = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
REPO_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
FULL_REPO = re.compile(r"^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/([A-Za-z0-9_.-]{1,100})$")
PROJECT_REF = re.compile(r"^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/projects/([1-9][0-9]*)$")
BRANCH = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$")
VISIBILITIES = ("private", "public", "internal")
#: Who can see a repo, from fewest to most. A repo may not be seen by more than were asked for.
OPENNESS = {"private": 0, "internal": 1, "public": 2}
RULESET_NAME = "fleet-default-branch"
#: The status check a pull request must pass (the fleet's ci.status_context).
REQUIRED_CHECK = "test"
#: Set on a repo when Flo creates it: one that people can read, and one with the product's mark from the portal, which
#: is what the tools go by. A repo Flo made for another product has another mark.
CREATED_TOPIC = "fleet-created"
MARK_TOPIC = "fleet-made-"
MARK = re.compile(r"^[0-9a-f]{16,40}$")
OWNER_CODE = re.compile(r"fleet-owner-[a-z0-9-]{1,63}-[0-9a-f]{32}(?![0-9a-z-])")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
#: Issues are read newest first, this many pages of 50, back to when the code was given out.
ISSUE_PAGES = 10
WORKFLOW_DIR = ".github/workflows"
WORKFLOW_PATH = f"{WORKFLOW_DIR}/test.yml"
TEST_BRANCH = "fleet/test-workflow"
SDLC_BRANCH = "fleet/sdlc-yaml"
#: A pull request this young may still get its first check.
CHECKS_COME = timedelta(minutes=4)
#: The pull request with the job files comes from a branch named after their text, so new files make a new pull request.
JOBS_BRANCH = "fleet/agent-jobs-" + hashlib.sha256("".join(JOB_FILES.values()).encode("utf-8")).hexdigest()[:8]
SECRET_SHAPES = re.compile(r"(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})")


class GitHubError(Exception):
    def __init__(self, error: str, status: int, reason: str):
        super().__init__(reason)
        self.error = error
        self.status = status
        self.reason = reason


def _fail(error: str, reason: str, status: int = 0) -> str:
    return json.dumps({"ok": False, "error": error, "status": status, "reason": _scrub(reason)})


def _ok(**fields) -> str:
    return json.dumps({"ok": True, **fields})


def _scrub(text: str) -> str:
    """Never echo the run token or anything shaped like a credential."""
    out = str(text or "")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if len(token) >= 4:
        out = out.replace(token, "[redacted]")
    return SECRET_SHAPES.sub("[redacted]", out)[:500]


def _dry(arguments: dict, context: dict) -> bool:
    return bool((context or {}).get("dryRun") or (arguments or {}).get("dryRun"))


def _connection() -> tuple[str, str]:
    base = (os.environ.get("GITHUB_BASE_URL") or "").strip().rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not base or not token:
        raise GitHubError("github_not_configured", 0, "This agent has no GitHub route: GITHUB_BASE_URL or FACTORY_RUN_TOKEN is not set. The factory sets both when the agent's policy has the github route.")
    return base, token


def _request(method: str, path: str, body: object | None = None, org: str | None = None) -> tuple[int, object]:
    """One call to GitHub through the egress. Returns (status, parsed JSON or None). Raises GitHubError when unreachable."""
    base, token = _connection()
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "fleet-onboard-product",
    }
    if org:
        headers["X-GitHub-Org"] = org
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)

    def once(timeout: float) -> tuple[int, bytes]:
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return getattr(resp, "status", 200), resp.read()
        except urllib.error.HTTPError as err:
            try:
                return err.code, err.read()
            except (OSError, http.client.HTTPException):
                return err.code, b""
            finally:
                err.close()

    try:
        status, raw = read_again(once, TIMEOUT_SECONDS) if method == "GET" else once(TIMEOUT_SECONDS)
    except (urllib.error.URLError, http.client.HTTPException, OSError) as err:
        reason = getattr(err, "reason", err)
        raise GitHubError("github_unreachable", 0, f"GitHub could not be reached through the factory ({reason}). Try again in a moment.")
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except (ValueError, UnicodeDecodeError):
        parsed = None
    return status, parsed


def _message(body: object) -> str:
    if isinstance(body, dict):
        msg = body.get("message") or body.get("error") or ""
        errors = body.get("errors")
        if isinstance(errors, list) and errors:
            first = errors[0]
            detail = first.get("message") if isinstance(first, dict) else str(first)
            if detail:
                msg = f"{msg}: {detail}" if msg else str(detail)
        return _scrub(str(msg))
    return ""


def _graphql(org: str, query: str, variables: dict) -> dict:
    status, body = _request("POST", "/graphql", {"query": query, "variables": variables}, org=org)
    if status in (401, 403, 404):
        raise GitHubError("app_cannot_use_boards", status, f"Flo's GitHub App cannot use boards in {org}: it needs Organization projects (write) there and must be installed on {org}.")
    if status != 200 or not isinstance(body, dict):
        raise GitHubError("github_failed", status, f"GitHub's GraphQL API answered {status}{': ' + _message(body) if _message(body) else ''}.")
    errors = body.get("errors")
    if errors:
        first = errors[0] if isinstance(errors, list) and errors else {}
        kind = first.get("type") if isinstance(first, dict) else ""
        text = _scrub(first.get("message", "") if isinstance(first, dict) else str(first))
        if kind == "NOT_FOUND":
            raise GitHubError("not_found", 404, text)
        if kind in ("FORBIDDEN", "INSUFFICIENT_SCOPES"):
            raise GitHubError("app_cannot_use_boards", 403, f"Flo's GitHub App cannot use boards in {org}: it needs Organization projects (write) there. GitHub said: {text}")
        raise GitHubError("github_failed", status, f"GitHub refused the board request: {text}")
    return body.get("data") or {}


def _run(fn, arguments: dict, context: dict) -> str:
    try:
        return fn(arguments or {}, context or {})
    except GitHubError as err:
        return _fail(err.error, err.reason, err.status)


# --- instructions -------------------------------------------------------------------------------------------------

def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


# --- create_product_repo ------------------------------------------------------------------------------------------

def _mark_created(repo: str, body: dict, mark: str) -> None:
    """Without the mark the repo counts as someone else's, so onboarding says so at once instead of at the next tool."""
    names = sorted({str(t) for t in body.get("topics") or []} | {CREATED_TOPIC, MARK_TOPIC + mark})
    for wait in (*RETRY_DELAYS, None):
        status, answer = _request("PUT", f"/repos/{repo}/topics", {"names": names})
        if status == 200:
            return
        if status not in (404, 409) or wait is None:
            raise GitHubError("repo_not_marked", status, f"Flo created {repo} but could not mark it as made for this product (status {status}{': ' + _message(answer) if _message(answer) else ''}), "
                              f"so she cannot tell it from someone else's repo later. Delete the empty repo {repo} and start Flo again, or prove in the Product Portal that it is yours.")
        time.sleep(wait)


# --- whose repo it is ---------------------------------------------------------------------------------------------

REPO_ISSUES = (
    "query($o:String!,$n:String!,$c:String){repository(owner:$o,name:$n){issues(first:50,after:$c,orderBy:{field:CREATED_AT,direction:DESC})"
    "{pageInfo{hasNextPage endCursor}nodes{number body createdAt lastEditedAt author{__typename login}}}}}"
)


def _instant(text: object) -> datetime | None:
    try:
        at = datetime.fromisoformat(str(text).replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else None


def _prove(repo: str, ownership: object, enough: tuple[str, ...] = ("admin",)) -> dict:
    """Who with admin permission on the repo posted the one-time code there. Raises ownership_not_proven otherwise.

    `enough` names the permissions that count. Anything that changes a repo asks for admin; only check_repo_access, which
    changes nothing, also takes write (GitHub reports the maintain role as write).

    The issue must be unedited: someone who may write to the repo can edit an admin's issue, and the author stays the
    admin. Nothing an issue says is passed on, except a code that matches the hash.
    """
    nobody = f"no one with {' or '.join(enough)} permission on it posted the code in a new issue"

    def no(why: str) -> GitHubError:
        return GitHubError("ownership_not_proven", 0, f"It is not proven that {repo} belongs to this product's team, so nothing in it was changed: {why}.")

    given = ownership if isinstance(ownership, dict) else {}
    want, issued, expires = str(given.get("code_sha256") or ""), _instant(given.get("issued_at")), _instant(given.get("expires_at"))
    if not SHA256.match(want) or not issued or not expires:
        raise no("ownership is not what the portal gave")
    owner, name = repo.split("/")
    # GitHub's clock and the portal's may differ a little.
    since = issued - timedelta(minutes=10)
    try:
        cursor = None
        for _ in range(ISSUE_PAGES):
            data = _graphql(owner, REPO_ISSUES, {"o": owner, "n": name, "c": cursor})
            page = ((data.get("repository") or {}).get("issues")) or {}
            for issue in page.get("nodes") or []:
                at = _instant(issue.get("createdAt"))
                if not at or at < since:
                    raise no(nobody)
                author = issue.get("author") or {}
                code = next((c for c in OWNER_CODE.findall(str(issue.get("body") or ""))
                             if hmac.compare_digest(hashlib.sha256(c.encode("ascii")).hexdigest(), want)), None)
                login = str(author.get("login") or "")
                if not code or at > expires or issue.get("lastEditedAt") or author.get("__typename") != "User" or not login:
                    continue
                status, may = _request("GET", f"/repos/{repo}/collaborators/{urllib.parse.quote(login, safe='')}/permission")
                if status == 200 and isinstance(may, dict) and may.get("permission") in enough:
                    return {"proven": True, "login": login, "issue": int(issue.get("number") or 0), "code": code,
                            # Whoever only wrote is not taken for an admin later.
                            **({"permission": may["permission"]} if "write" in enough else {})}
            info = page.get("pageInfo") or {}
            if not info.get("hasNextPage"):
                break
            cursor = info.get("endCursor")
    except GitHubError as err:
        raise err if err.error == "ownership_not_proven" else no("GitHub could not be asked")
    raise no(nobody)


def _made_for(info: object, mark: object) -> bool:
    return isinstance(mark, str) and bool(MARK.match(mark)) and isinstance(info, dict) and MARK_TOPIC + mark in (info.get("topics") or [])


def _repo_exists(repo: str) -> GitHubError:
    return GitHubError("repo_exists", 0, f"A repo named {repo} already exists, and Flo did not make it for this product, so nothing in it was changed. "
                       "The product team proves in the Product Portal that it is theirs, or gives the product's repo another name there.")


def _may_change(repo: str, arguments: dict, unseen: str = "repo_not_found") -> dict:
    """Every change to a repo comes after this: Flo made it for this product, or it is proven to be the team's."""
    waits = list(RETRY_DELAYS)
    while True:
        status, info = _request("GET", f"/repos/{repo}")
        if status == 200 or status not in (404, 409) or not waits:
            break
        time.sleep(waits.pop(0))
    if status != 200:
        raise GitHubError(unseen, status, f"Flo's GitHub App cannot see {repo} (status {status}): create the repo first, or install the app on the repo.")
    if _made_for(info, arguments.get("mark")):
        return {"made": True, "ownership": None}
    if not arguments.get("ownership"):
        raise _repo_exists(repo)
    return {"made": False, "ownership": _prove(repo, arguments["ownership"])}


def _repo_view(body: dict) -> dict:
    full = body.get("full_name") or ""
    return {
        "fullName": full,
        "htmlUrl": body.get("html_url") or "",
        "defaultBranch": body.get("default_branch") or "",
        "nodeId": body.get("node_id") or "",
        "private": bool(body.get("private", True)),
        "visibility": body.get("visibility") or ("private" if body.get("private", True) else "public"),
        "empty": int(body.get("size") or 0) == 0,
    }


def _create_repo(arguments: dict, context: dict) -> str:
    org = str(arguments.get("org") or "").strip()
    name = str(arguments.get("name") or "").strip()
    visibility = str(arguments.get("visibility") or "private").strip()
    description = str(arguments.get("description") or name)[:300]
    template = str(arguments.get("template") or "").strip()
    base_branch = str(arguments.get("base_branch") or "").strip()
    mark = str(arguments.get("mark") or "").strip()
    if not MARK.match(mark):
        return _fail("input_invalid", "mark is required: onboarding.mark from the wake, exactly.")
    if not ORG.match(org):
        return _fail("input_invalid", f'"{org}" is not a GitHub organization name.')
    if base_branch and not BRANCH.match(base_branch):
        return _fail("input_invalid", f'"{base_branch}" is not a valid branch name.')
    if not REPO_NAME.match(name):
        return _fail("input_invalid", f'"{name}" is not a valid repo name.')
    if visibility not in VISIBILITIES:
        return _fail("input_invalid", f'visibility must be one of {", ".join(VISIBILITIES)}, not "{visibility}".')
    if template and not FULL_REPO.match(template):
        return _fail("input_invalid", f'template "{template}" must be owner/name.')
    full = f"{org}/{name}"
    if template:
        path = f"/repos/{template}/generate"
        body = {"owner": org, "name": name, "description": description, "private": visibility != "public", "include_all_branches": False}
    else:
        path = f"/orgs/{urllib.parse.quote(org)}/repos"
        body = {"name": name, "description": description, "private": visibility != "public", "visibility": visibility, "auto_init": True}
    if _dry(arguments, context):
        return _ok(dryRun=True, repo={"fullName": full}, request={"method": "POST", "path": path, "body": body})

    def answer(view: dict, existed: bool, ownership: dict | None = None, again: bool = False) -> str:
        note = (f"A repo named {full} already existed, so Flo did not create it. It is proven to belong to this product's team. Onboarding goes on only if its "
                f"{SDLC_PATH} is missing or identical; commit_sdlc_yaml never overwrites a different one.") if existed else (
            f"Flo created {full} for this product in an earlier try." if again else "")
        seen = view.get("visibility") or "public"
        if OPENNESS.get(seen, 2) > OPENNESS[visibility]:
            return json.dumps({"ok": False, "error": "repo_visibility_mismatch", "status": 0, "existed": existed, "repo": view,
                               "reason": f"{full}{' already exists and' if existed else ''} is {seen}, but a {visibility} repo was asked for. "
                                         f"Nothing was committed. A person who owns {full} makes it {visibility}, or choose another repo name, then start Flo again."})
        have = view.get("defaultBranch") or ""
        if base_branch and have and have != base_branch:
            return json.dumps({"ok": False, "error": "base_branch_mismatch", "status": 0, "existed": existed, "repo": view,
                               "reason": f"{full}'s default branch is {have}, but fleet configuration says the base branch is {base_branch}. "
                                         f"{SDLC_PATH} was not committed. Set the base branch to {have} in fleet configuration, or create {base_branch} in {full}, then start Flo again."})
        return _ok(existed=existed, repo=view, ownership=ownership, **({"note": note} if note else {}))

    status, created = _request("POST", path, body)
    if status == 201 and isinstance(created, dict):
        _mark_created(full, created, mark)
        return answer(_repo_view(created), False)
    if status == 422:
        # Most often "name already exists on this account". Whose it is comes before anything else about it.
        got, existing = _request("GET", f"/repos/{full}")
        if _made_for(existing if got == 200 else None, mark):
            return answer(_repo_view(existing), False, again=True)
        if got == 200 or "already exists" in _message(created).lower():
            if not arguments.get("ownership"):
                raise _repo_exists(full)
            proof = _prove(full, arguments["ownership"])
            got, existing = _request("GET", f"/repos/{full}")
            if got != 200 or not isinstance(existing, dict):
                raise GitHubError("repo_not_found", got, f"Flo's GitHub App cannot see {full} (status {got}). Install the app on it, then start Flo again.")
            return answer(_repo_view(existing), True, proof)
        return _fail("repo_not_created", f"GitHub refused to create {full}: {_message(created) or 'the request was not valid'}.", status)
    if status in (401, 403):
        return _fail("app_cannot_create_repos", f"Flo's GitHub App cannot create repos in {org}: it needs Administration (write) there.", status)
    if status == 404:
        if template:
            return _fail("template_not_found", f"Flo's GitHub App cannot read the template {template}, or it is not a template repo. Install the app on it or fix the template.", status)
        return _fail("app_cannot_create_repos", f"Flo's GitHub App cannot create repos in {org}: it needs Administration (write) there, and must be installed on {org}.", status)
    return _fail("repo_not_created", f"GitHub did not create {full} (status {status}{': ' + _message(created) if _message(created) else ''}).", status)


# --- create_linked_board ------------------------------------------------------------------------------------------

REPO_PROJECTS = (
    "query($o:String!,$n:String!){repository(owner:$o,name:$n){id projectsV2(first:50){nodes{id number title url items{totalCount}}}}}"
)
WHOAMI = "query{viewer{login}}"
ORG_ID = "query($l:String!){organization(login:$l){id}}"
TEMPLATE_PROJECT = "query($l:String!,$n:Int!){organization(login:$l){projectV2(number:$n){id url}}}"
# Created already linked to the repo (CreateProjectV2Input.repositoryId), so a retry never leaves an unlinked board.
CREATE_PROJECT = "mutation($o:ID!,$t:String!,$r:ID!){createProjectV2(input:{ownerId:$o,title:$t,repositoryId:$r}){projectV2{id number url title}}}"
COPY_PROJECT = (
    "mutation($o:ID!,$p:ID!,$t:String!){copyProjectV2(input:{ownerId:$o,projectId:$p,title:$t,includeDraftIssues:false})"
    "{projectV2{id number url title}}}"
)
LINK_PROJECT = "mutation($p:ID!,$r:ID!){linkProjectV2ToRepository(input:{projectId:$p,repositoryId:$r}){repository{id}}}"
# Boards of the organization with a title, to find a copy an earlier try made and did not link.
ORG_PROJECTS = (
    "query($l:String!,$q:String!){organization(login:$l){projectsV2(first:50,query:$q){nodes{id number title url closed "
    "items{totalCount} repositories(first:1){totalCount}}}}}"
)
STATUS_FIELD = (
    'query($p:ID!){node(id:$p){... on ProjectV2{field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name color description}}}}}}'
)
# UpdateProjectV2FieldInput.singleSelectOptions replaces the field's options with the list given
# ([ProjectV2SingleSelectFieldOptionInput!]: id?, name!, color!, description!). An option sent with its id keeps that id.
UPDATE_STATUS = (
    "mutation($f:ID!,$o:[ProjectV2SingleSelectFieldOptionInput!]){updateProjectV2Field(input:{fieldId:$f,singleSelectOptions:$o})"
    "{projectV2Field{... on ProjectV2SingleSelectField{id options{name}}}}}"
)


def _set_status_columns(org: str, project_id: str, columns: list[str]) -> list[str]:
    """Make the board's Status options exactly `columns`, in order. Kept options keep their ids. Returns the names set."""
    data = _graphql(org, STATUS_FIELD, {"p": project_id})
    field = ((data.get("node") or {}).get("field") or {})
    field_id = field.get("id")
    if not field_id:
        raise GitHubError("board_not_created", 0, "GitHub did not return the board's Status field, so its columns were not set.")
    current = field.get("options") or []
    if [o.get("name") for o in current] == columns:
        return columns
    by_name = {o.get("name"): o for o in current if isinstance(o, dict)}
    options = []
    for name in columns:
        have = by_name.get(name)
        option = {"name": name, "color": (have or {}).get("color") or "GRAY", "description": (have or {}).get("description") or ""}
        if have and have.get("id"):
            option["id"] = have["id"]
        options.append(option)
    updated = _graphql(org, UPDATE_STATUS, {"f": field_id, "o": options})
    got = ((updated.get("updateProjectV2Field") or {}).get("projectV2Field") or {})
    if not got.get("id"):
        raise GitHubError("board_not_created", 0, "GitHub did not set the board's columns.")
    return columns


def _unused_copy(org: str, title: str, template_id: str) -> dict | None:
    """The newest open board in org with exactly this title that no repo is linked to and that holds no item."""
    found = _graphql(org, ORG_PROJECTS, {"l": org, "q": title})
    nodes = (((found.get("organization") or {}).get("projectsV2") or {}).get("nodes")) or []
    unused = [p for p in nodes if isinstance(p, dict) and p.get("title") == title and p.get("id") != template_id and not p.get("closed")
              and (p.get("repositories") or {}).get("totalCount") == 0 and (p.get("items") or {}).get("totalCount") == 0]
    return max(unused, key=lambda p: int(p.get("number") or 0), default=None)


def _create_board(arguments: dict, context: dict) -> str:
    org = str(arguments.get("org") or "").strip()
    repo = str(arguments.get("repo") or "").strip()
    title = str(arguments.get("title") or "").strip()[:120]
    columns = [str(c).strip() for c in (arguments.get("columns") or []) if str(c).strip()]
    template = str(arguments.get("template_project") or "").strip()
    if not ORG.match(org):
        return _fail("input_invalid", f'"{org}" is not a GitHub organization name.')
    if "/" not in repo:
        repo = f"{org}/{repo}"
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if not title:
        return _fail("input_invalid", "The board title is required.")
    tm = PROJECT_REF.match(template) if template else None
    if template and not tm:
        return _fail("input_invalid", f'board template "{template}" must be org/projects/N.')
    if _dry(arguments, context):
        return _ok(dryRun=True, board={"title": title, "org": org, "repo": repo, "columns": columns, "template": template or None})
    _may_change(repo, arguments)
    return _linked_board(org, repo, title, columns, template)


def _linked_board(org: str, repo: str, title: str, columns: list[str], template: str, keep_used: bool = False) -> str:
    """The board with this title that is linked to the repo, made when there is none. `keep_used`: one that holds items is the team's own, and its
    columns stay, because a card in a column that is taken away loses it."""
    owner, name = repo.split("/")
    tm = PROJECT_REF.match(template) if template else None

    def result(project: dict, existed: bool, set_columns: list[str]) -> str:
        number = int(project.get("number") or 0)
        return _ok(
            existed=existed,
            board={
                "board": f"{org}/projects/{number}",
                "id": project.get("id") or "",
                "number": number,
                "url": project.get("url") or "",
                "title": project.get("title") or title,
                "columns": set_columns,
                "repo": repo,
            },
        )

    try:
        repo_data = _graphql(owner, REPO_PROJECTS, {"o": owner, "n": name}).get("repository") or {}
    except GitHubError as err:
        if err.error != "not_found":
            raise
        repo_data = {}
    repo_id = repo_data.get("id")
    if not repo_id:
        return _fail("repo_not_found", f"Flo's GitHub App cannot see {repo}. Create the repo first, or install the app on it.", 404)
    for p in (repo_data.get("projectsV2") or {}).get("nodes") or []:
        if isinstance(p, dict) and p.get("title") == title:
            used = keep_used and (p.get("items") or {}).get("totalCount") != 0
            done = _set_status_columns(org, p["id"], columns) if columns and not template and not used else [] if used else columns
            return result(p, True, done)

    # Only a board already linked to this repo is reused. A board elsewhere in the org with the same title is someone
    # else's: it is never touched, and a new board is made.
    org_data = _graphql(org, ORG_ID, {"l": org}).get("organization") or {}
    owner_id = org_data.get("id")
    if not owner_id:
        return _fail("app_cannot_use_boards", f"Flo's GitHub App cannot use boards in {org}: it needs Organization projects (write) there.", 403)
    if tm:
        tmpl = _graphql(tm.group(1), TEMPLATE_PROJECT, {"l": tm.group(1), "n": int(tm.group(2))})
        tmpl_id = ((tmpl.get("organization") or {}).get("projectV2") or {}).get("id")
        if not tmpl_id:
            return _fail("template_not_found", f"GitHub did not find the board template {template}.", 404)
        # A copy and its link are two calls: a try that stopped between them left a board to link, not to copy again.
        project = _unused_copy(org, title, tmpl_id)
        if not project:
            copied = _graphql(org, COPY_PROJECT, {"o": owner_id, "p": tmpl_id, "t": title})
            project = (copied.get("copyProjectV2") or {}).get("projectV2")
    else:
        created = _graphql(org, CREATE_PROJECT, {"o": owner_id, "t": title, "r": repo_id})
        project = (created.get("createProjectV2") or {}).get("projectV2")
    if not project or not project.get("id"):
        return _fail("board_not_created", f"GitHub did not create the board {title} in {org}.")
    done = _set_status_columns(org, project["id"], columns) if columns and not template else columns
    if tm:
        # A copied board is linked after it is made.
        linked = _graphql(org, LINK_PROJECT, {"p": project["id"], "r": repo_id})
        if not ((linked.get("linkProjectV2ToRepository") or {}).get("repository") or {}).get("id"):
            return _fail("board_not_linked", f"GitHub copied the board {title} but did not link it to {repo}. Link it to {repo} on GitHub, then start Flo again.")
    return result(project, False, done)


# --- default branch ruleset ---------------------------------------------------------------------------------------

# GitHub's number for the repository role "admin". An app has no such role, so no agent gets around the rules.
REPO_ADMINS = {"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}


def _ruleset(made: bool = False) -> dict:
    """The rules for the default branch. In a repo made for the product its admins can get around them; in another one nobody can."""
    return {
        "name": RULESET_NAME,
        "target": "branch",
        "enforcement": "active",
        "bypass_actors": [REPO_ADMINS] if made else [],
        "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
        "rules": [
            {"type": "deletion"},
            {"type": "non_fast_forward"},
            {"type": "pull_request", "parameters": {
                "required_approving_review_count": 1, "dismiss_stale_reviews_on_push": True,
                "require_code_owner_review": False, "require_last_push_approval": False, "required_review_thread_resolution": False}},
            {"type": "required_status_checks", "parameters": {
                "strict_required_status_checks_policy": False, "required_status_checks": [{"context": REQUIRED_CHECK}]}},
        ],
    }


def _missing_protection(rules: list) -> list[str]:
    """What the rules in force on a branch do not require, of what a product's default branch needs."""
    of = lambda kind: [r.get("parameters") or {} for r in rules if isinstance(r, dict) and r.get("type") == kind]
    pulls = of("pull_request")
    missing = []
    if not pulls:
        missing.append("a pull request")
    if not any(int(p.get("required_approving_review_count") or 0) >= 1 for p in pulls):
        missing.append("one approval")
    if not any(p.get("dismiss_stale_reviews_on_push") for p in pulls):
        missing.append("dismissing approvals on new commits")
    if not any(c.get("context") == REQUIRED_CHECK for p in of("required_status_checks") for c in p.get("required_status_checks") or []):
        missing.append(f"the {REQUIRED_CHECK} status check")
    if not of("non_fast_forward"):
        missing.append("no force push")
    if not of("deletion"):
        missing.append("no deletion")
    return missing


def _refused_ruleset(status: int, body: object) -> str:
    message = _message(body)
    if status == 403 and "upgrade" in message.lower():
        return f"the organization's GitHub plan does not allow rulesets on this repo (GitHub said: {message})"
    if status in (401, 403, 404):
        return f"Flo's GitHub App may not set rulesets there: it needs Administration (write) on the repo (status {status}{', GitHub said: ' + message if message else ''})"
    return f"GitHub did not create the ruleset (status {status}{': ' + message if message else ''})"


def _starter_workflow_text(branch: str) -> str:
    return f"""# Starter workflow, added when the fleet created this repo. It reports the check `{REQUIRED_CHECK}`, which a pull request must
# pass before it can merge. Replace the last step with the product's own tests and keep the job name.
# The tests get an empty PostgreSQL in DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD. It is there only during this job.
name: {REQUIRED_CHECK}
on:
  pull_request:
  push:
    branches: [{json.dumps(branch)}]
permissions:
  contents: read
jobs:
  {REQUIRED_CHECK}:
    name: {REQUIRED_CHECK}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      DB_HOST: 127.0.0.1
      DB_PORT: "5432"
      DB_NAME: app_test
      DB_USER: app_test
      DB_PASSWORD: only-for-this-job
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - name: Start the database for the tests
        run: |
          # GitHub's runner has PostgreSQL installed and stopped. Without it, only tests that need a database fail.
          if ! {{ sudo systemctl start postgresql.service &&
            timeout 60 sh -c "until pg_isready -q -h $DB_HOST -p $DB_PORT; do sleep 1; done" &&
            sudo -u postgres psql -q -v ON_ERROR_STOP=1 -c "CREATE ROLE $DB_USER LOGIN CREATEDB PASSWORD '$DB_PASSWORD'" -c "CREATE DATABASE $DB_NAME OWNER $DB_USER"; }}; then
            echo "::warning::This runner started no PostgreSQL, so tests that need a database cannot pass here."
          fi
      - name: Run the tests
        run: |
          if [ -f package.json ]; then
            if [ -f package-lock.json ]; then npm ci; else npm install; fi
            npm test --if-present
          else
            echo "::warning::This repo has no tests yet. Replace this step with the product's tests."
          fi
"""


def _add_starter_workflow(repo: str, branch: str, default: str = "") -> dict:
    """Add the starter workflow to a branch, unless it already has a workflow (from its template, or an earlier try). `default` is the default
    branch when the workflow goes on another one first."""
    def answer(added: bool, reason: str = "") -> dict:
        return {"added": added, "path": WORKFLOW_PATH, **({"reason": _scrub(reason)} if reason else {})}

    where = f"/repos/{repo}/contents/"
    try:
        status, listed = _request("GET", f"{where}{WORKFLOW_DIR}?ref={urllib.parse.quote(branch, safe='')}")
        names = [str(f.get("name")) for f in listed if isinstance(f, dict)] if status == 200 and isinstance(listed, list) else []
        if "test.yml" in names:
            return answer(False, "The repo already has it.")
        names = [n for n in names if n not in JOB_FILES]
        if names:
            return answer(False, f"The repo already has workflows ({', '.join(names[:5])}), so none was added. Pull requests merge only when one of them reports a check named {REQUIRED_CHECK}.")
        if status not in (200, 404):
            return answer(False, f"The starter workflow was not added: the repo's workflows could not be read (status {status}).")
        put, body = _request("PUT", where + WORKFLOW_PATH, {
            "message": f"Add a starter workflow that reports {REQUIRED_CHECK}", "branch": branch,
            "content": base64.b64encode(_starter_workflow_text(default or branch).encode("utf-8")).decode("ascii")})
        if put in (200, 201):
            return answer(True)
        why = f"Flo's GitHub App may not add workflows: it needs Workflows (write) on the repo (status {put}). The person who manages the app adds that permission on GitHub, and an owner of the organization accepts it" if put in (401, 403, 404) \
            else f"GitHub refused it (status {put}{': ' + _message(body) if _message(body) else ''})"
        return answer(False, f"The starter workflow was not added: {why}. Pull requests cannot merge until a workflow reports a check named {REQUIRED_CHECK}.")
    except GitHubError as err:
        return answer(False, f"The starter workflow was not added: {err.reason}")


# --- the workflows Tessa and Thanos start (docs/agent-ci-jobs.md) ----------------------------------------------------

def _put_job_files(repo: str, branch: str) -> None:
    """Commit each job file that the branch does not hold exactly."""
    for name, text in JOB_FILES.items():
        have = _job_file(repo, branch, name)
        if have and have[0] == text:
            continue
        body = {"message": f"Add {name}, which a fleet agent starts", "branch": branch, "content": base64.b64encode(text.encode("utf-8")).decode("ascii")}
        status, answer = _request("PUT", f"/repos/{repo}/contents/{WORKFLOW_DIR}/{name}", {**body, "sha": have[1]} if have else body)
        if status not in (200, 201):
            raise GitHubError("app_cannot_write", status, f"GitHub did not take {name} (status {status}{': ' + _message(answer) if _message(answer) else ''})"
                              + (". Flo's GitHub App needs Contents (write) and Workflows (write) on the repo" if status in (401, 403, 404) else ""))


def _job_file(repo: str, branch: str, name: str) -> tuple[str | None, str] | None:
    """The file's text and blob sha on the branch, or None when it is not there."""
    status, body = _request("GET", f"/repos/{repo}/contents/{WORKFLOW_DIR}/{name}?ref={urllib.parse.quote(branch, safe='')}")
    if status == 404:
        return None
    if status != 200 or not isinstance(body, dict):
        raise GitHubError("github_failed", status, f"GitHub did not show {name} (status {status})")
    try:
        text = base64.b64decode(str(body.get("content") or "")).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        text = None
    return text, str(body.get("sha") or "")


def _last_pull(repo: str, branch: str, head: str) -> dict | None:
    """The newest pull request from this branch of Flo's, open or closed."""
    owner = repo.split("/")[0]
    status, pulls = _request("GET", f"/repos/{repo}/pulls?state=all&per_page=1&base={urllib.parse.quote(branch, safe='')}&head={urllib.parse.quote(owner + ':' + head, safe='')}")
    if status != 200 or not isinstance(pulls, list):
        raise GitHubError("github_failed", status, f"GitHub did not list the pull requests (status {status})")
    return pulls[0] if pulls and isinstance(pulls[0], dict) else None


def _one_pull(repo: str, branch: str, head: str, put, title: str, body: str) -> tuple[str, str]:
    """(open or closed, address) of the one pull request from this branch of Flo's. It is made when there never was one."""
    had = _last_pull(repo, branch, head)
    if had:
        return "open" if had.get("state") == "open" else "closed", str(had.get("html_url") or "")
    if _request("GET", f"/repos/{repo}/branches/{urllib.parse.quote(head, safe='')}")[0] == 404:
        got, base = _request("GET", f"/repos/{repo}/branches/{urllib.parse.quote(branch, safe='')}")
        sha = (base.get("commit") or {}).get("sha") if got == 200 and isinstance(base, dict) else ""
        if not sha:
            raise GitHubError("branch_not_found", got, f"GitHub did not show the branch {branch} (status {got})")
        made, said = _request("POST", f"/repos/{repo}/git/refs", {"ref": f"refs/heads/{head}", "sha": sha})
        if made not in (200, 201):
            raise GitHubError("app_cannot_write", made, f"GitHub did not make the branch {head} (status {made}{': ' + _message(said) if _message(said) else ''})")
    put(repo, head)
    opened, said = _request("POST", f"/repos/{repo}/pulls", {"title": title, "head": head, "base": branch, "body": body})
    if opened not in (200, 201) or not isinstance(said, dict) or not said.get("html_url"):
        raise GitHubError("pull_request_not_opened", opened, f"GitHub did not open the pull request (status {opened}{': ' + _message(said) if _message(said) else ''})")
    return "open", str(said["html_url"])


def _jobs(repo: str, branch: str, straight: bool) -> dict:
    """Put the job files on the default branch: straight in a repo Flo is setting up, elsewhere through a pull request."""
    def answer(state: str, **more) -> dict:
        return {"repo": repo, "branch": branch, "state": state, **more}

    try:
        if straight and not _needs_pull_request(repo, branch):
            _put_job_files(repo, branch)
            return answer("ready")
        if all((_job_file(repo, branch, name) or ("",))[0] == text for name, text in JOB_FILES.items()):
            return answer("ready")
        state, url = _one_pull(repo, branch, JOBS_BRANCH, _put_job_files, "Let the fleet's Tessa and Thanos run their tools in GitHub Actions",
                               "The Agent Factory gives agents no shell, browser or cloud tools. With these two files Tessa (tests) and Thanos (deploys) "
                               "start a job here instead. Each file only calls the fleet's own workflow; none of this repository's code runs in it, and it "
                               "runs only when it is started by hand or by the agent.\n\nWhat they do and which access they have: "
                               "docs/agent-ci-jobs.md in BeerCanLabs/bcl-fleet.")
        if state == "closed":
            return answer("closed", url=url, reason="A person closed the pull request with these files, or removed them after it was merged, so Flo opened no other. Reopen it, or add the files by hand.")
        return answer("pull-request", url=url)
    except GitHubError as err:
        return answer("failed", reason=_scrub(f"The workflows for Tessa and Thanos were not added to {repo}: {err.reason}."))


def _add_test_workflow(arguments: dict, context: dict) -> str:
    """The starter workflow for a repo that has nothing to check a pull request with, through a pull request like any other: Rev reviews it, and
    the merge gate lets it in once its own check is green."""
    repo = str(arguments.get("repo") or "").strip()
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo)
    if arguments.get("registered") is not True:
        return _fail("ownership_not_proven", f"Nothing says that {repo} is registered for the product, so nothing was offered there.")
    status, info = _request("GET", f"/repos/{repo}")
    branch = str(info.get("default_branch") or "") if status == 200 and isinstance(info, dict) else ""
    if not branch:
        return _fail("repo_not_found", f"Flo's GitHub App cannot see {repo} (status {status}).", status)

    def put(to: str, head: str) -> None:
        added = _add_starter_workflow(to, head, branch)
        if not added["added"] and "already has it" not in added["reason"]:
            raise GitHubError("app_cannot_write", 0, added["reason"])

    try:
        state, url = _one_pull(repo, branch, TEST_BRANCH, put, f"Add a workflow that reports the check {REQUIRED_CHECK}",
                               f"No check runs on pull requests here, and the fleet merges nothing without one. This workflow runs the product's tests when there are any and reports `{REQUIRED_CHECK}`. It holds no secret and may only read the repository.")
    except GitHubError as err:
        if err.error == "github_unreachable" or err.status >= 500:
            raise  # nobody has to do anything about that; the next call may pass
        return _ok(state="failed", checks="person", needs=_scrub(err.reason))
    if state == "closed":
        return _ok(state="closed", url=url, checks="person", needs=f"Someone who may write to the repo has to open {url} again, or add a workflow that checks pull requests.")
    return _ok(state="pull-request", url=url)


def _add_fleet_workflows(arguments: dict, context: dict) -> str:
    repo = str(arguments.get("repo") or "").strip()
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo)
    if arguments.get("ownership"):
        # A repo that is not registered for the product yet.
        _prove(repo, arguments["ownership"], ("admin", "write"))
    elif arguments.get("registered") is not True:
        return _fail("ownership_not_proven", f"The wake says neither that {repo} is registered for the product nor how to prove whose it is, so nothing was offered there.")
    status, info = _request("GET", f"/repos/{repo}")
    branch = str(info.get("default_branch") or "") if status == 200 and isinstance(info, dict) else ""
    if not branch:
        return _fail("repo_not_found", f"Flo's GitHub App cannot see {repo} (status {status}).", status)
    return _ok(jobs=_jobs(repo, branch, False))


def _finish_repo(repo: str, made: bool, protect_existing: bool) -> dict:
    """What follows the sdlc.yaml commit: the starter workflow and the protection of a repo Flo made; nothing on others."""
    try:
        got, info = _request("GET", f"/repos/{repo}")
    except GitHubError as err:
        got, info = 0, {"message": err.reason}
    info = info if isinstance(info, dict) else {}
    branch = str(info.get("default_branch") or "") if got == 200 else ""
    if made and branch:
        # Before the protection: after it, every change needs a pull request.
        workflow = _add_starter_workflow(repo, branch)
        jobs = _jobs(repo, branch, True)
        return {"workflow": workflow, "jobs": jobs, "protection": _protect_default_branch(repo, made=True)}
    workflow = {"added": False, "path": WORKFLOW_PATH, "reason": "The repo existed before onboarding, so no workflow was added."}
    if protect_existing:
        return {"workflow": workflow, "protection": _protect_default_branch(repo)}
    protection = {"protected": False, "branch": branch, "ruleset": RULESET_NAME,
                  "reason": f"{repo} is not a repo Flo created, and nobody said yes to protecting it, so its branch rules were not changed."}
    if branch:
        try:
            protection["protected"] = _look_at_branch(repo, branch)["protected"]
        except GitHubError:
            protection["protected"] = None
        if protection["protected"]:
            del protection["reason"]
    return {"workflow": workflow, "protection": protection}


#: Without these an agent could merge its own work. The rest of _missing_protection is wanted, and named, but not this.
NEEDS_SOMEONE_ELSE = ("a pull request", "one approval", "dismissing approvals on new commits")


def _look_at_branch(repo: str, branch: str) -> dict:
    """Whether merging into the branch needs someone else's approval: True, False, or None when GitHub does not say."""
    ref = urllib.parse.quote(branch, safe="")
    status, rules = _request("GET", f"/repos/{repo}/rules/branches/{ref}?per_page=100")
    if status != 200 or not isinstance(rules, list):
        return {"protected": None, "reason": f"GitHub did not say which rules {repo} has (status {status})."}
    missing = _missing_protection(rules)
    if not any(m in NEEDS_SOMEONE_ELSE for m in missing):
        return {"protected": True, **({"reason": f"The default branch of {repo} also does not require {', '.join(missing)}."} if missing else {})}
    got, body = _request("GET", f"/repos/{repo}/branches/{ref}")
    if got != 200 or not isinstance(body, dict):
        return {"protected": None, "reason": f"GitHub did not say whether {repo} has an older branch protection rule (status {got})."}
    older = body.get("protection")
    if older.get("enabled") is True if isinstance(older, dict) else body.get("protected") is True and not rules:
        # protection.enabled is about the older kind only; protected may be true for a ruleset too. GitHub shows the
        # approval rule of the older kind only to an app that may administer the repo.
        return {"protected": None, "reason": f"{repo} has an older branch protection rule, whose settings Flo cannot read. A ruleset can be read."}
    return {"protected": False, "reason": f"The default branch of {repo} does not require {', '.join(missing)}."}


def _needs_pull_request(repo: str, branch: str) -> bool:
    """Whether a commit straight to the branch would be refused, because an earlier try got as far as protecting it."""
    status, rules = _request("GET", f"/repos/{repo}/rules/branches/{urllib.parse.quote(branch, safe='')}?per_page=100")
    return status == 200 and isinstance(rules, list) and any(isinstance(r, dict) and r.get("type") == "pull_request" for r in rules)


def _check_default_branches(arguments: dict, context: dict) -> str:
    """Reads only, so it needs no yes and no proof of ownership. One repo that cannot be read does not hide the others."""
    repos = arguments.get("repos")
    if not isinstance(repos, list) or not 1 <= len(repos) <= 50 or not all(isinstance(r, str) and FULL_REPO.match(r) for r in repos):
        return _fail("input_invalid", "repos must be a list of 1 to 50 repos, each owner/name.")
    if _dry(arguments, context):
        return _ok(dryRun=True, repos=repos)
    branches = []
    for repo in repos:
        try:
            status, info = _request("GET", f"/repos/{repo}")
            branch = str(info.get("default_branch") or "") if status == 200 and isinstance(info, dict) else ""
            seen = _look_at_branch(repo, branch) if branch else {"protected": None, "reason": f"Flo's GitHub App cannot see {repo} (status {status})."}
        except GitHubError as err:
            seen = {"protected": None, "reason": err.reason}
        branches.append({"repo": repo, **seen, **({"reason": _scrub(seen["reason"])} if "reason" in seen else {})})
    return _ok(branches=branches)


def _protect_default_branch(repo: str, made: bool = False) -> dict:
    """Protect the default branch and read back what is in force. Says protected only when GitHub shows every rule."""
    branch = ""

    def answer(reason: str = "") -> dict:
        out = {"protected": not reason, "branch": branch, "ruleset": RULESET_NAME}
        if reason:
            out["reason"] = _scrub(f"The default branch of {repo} is not protected: {reason}.")
        return out

    try:
        got, info = _request("GET", f"/repos/{repo}")
        branch = str(info.get("default_branch") or "") if got == 200 and isinstance(info, dict) else ""
        if not branch:
            return answer(f"its default branch could not be read (status {got})")
        rules_path = f"/repos/{repo}/rules/branches/{urllib.parse.quote(branch, safe='')}?per_page=100"

        def in_force() -> tuple[int, object, list[str] | None]:
            status, body = _request("GET", rules_path)
            return status, body, _missing_protection(body) if status == 200 and isinstance(body, list) else None

        _, _, missing = in_force()
        if missing == []:
            return answer()
        status, body = _request("POST", f"/repos/{repo}/rulesets", _ruleset(made))
        if status not in (200, 201, 422):
            return answer(_refused_ruleset(status, body))
        waits = list(RETRY_DELAYS)
        while True:
            seen, info, missing = in_force()
            if missing == []:
                return answer()
            if status == 422 or not waits:
                break
            time.sleep(waits.pop(0))
        if status == 422:
            return answer(f"GitHub refused the ruleset ({_message(body) or 'the request was not valid'}); a person who owns the repo checks its rulesets")
        if missing is None:
            return answer(f"the rules in force could not be read back (status {seen}{', GitHub said: ' + _message(info) if _message(info) else ''})")
        return answer(f"the ruleset was accepted but GitHub does not require {', '.join(missing)}")
    except GitHubError as err:
        return answer(err.reason)


# --- commit_sdlc_yaml ---------------------------------------------------------------------------------------------

#: test_command as the portal's file, a person or this tool may write it. Two files that differ only there are the same.
TEST_COMMAND = re.compile(r"^test_command[ \t]*:.*(?:\n|\Z)", re.MULTILINE)
ABOUT_TESTS = re.compile(r"^(?:# *)?test_command[ \t]*:.*(?:\n|\Z)", re.MULTILINE)
NO_TEST_COMMAND = ("sdlc.yaml sets no test_command, because the repo does not show one clear way to run its tests. When it has tests, add one line to "
                   "sdlc.yaml on the default branch, for example `test_command: npm test`. Cody's self-check runs it before review; until then Cody names the command.")


def _test_command(repo: str, ref: str) -> str:
    """The one command the repo's own files say its tests run with, or "" when they name none or more than one."""
    def said(name: str) -> str:
        status, body = _request("GET", f"/repos/{repo}/contents/{name}{ref}")
        try:
            return base64.b64decode(str(body.get("content") or "")).decode("utf-8") if status == 200 and isinstance(body, dict) else ""
        except (ValueError, UnicodeDecodeError):
            return ""

    try:
        status, listed = _request("GET", f"/repos/{repo}/contents/{ref}")
        names = {str(f.get("name")) for f in listed if isinstance(f, dict)} if status == 200 and isinstance(listed, list) else set()
        found = []
        if "package.json" in names:
            try:
                script = json.loads(said("package.json"))["scripts"]["test"]
            except (ValueError, KeyError, TypeError, RecursionError):
                script = ""
            # npm init writes a test script that only fails.
            if isinstance(script, str) and script.strip() and "no test specified" not in script:
                found.append("npm test")
        if "Makefile" in names and re.search(r"^test[ \t]*:(?!=)", said("Makefile"), re.MULTILINE):
            found.append("make test")
        # With these the tests run in an environment of the tool, which plain python3 does not have.
        if names & {"uv.lock", "poetry.lock", "pdm.lock", "Pipfile"}:
            return ""
        if "pytest.ini" in names or ("pyproject.toml" in names and "[tool.pytest" in said("pyproject.toml")):
            found.append("python3 -m pytest")
        found += [command for name, command in (("go.mod", "go test ./..."), ("Cargo.toml", "cargo test")) if name in names]
        return found[0] if len(found) == 1 else ""
    except GitHubError:
        return ""


def _commit_sdlc(arguments: dict, context: dict) -> str:
    repo = str(arguments.get("repo") or "").strip()
    branch = str(arguments.get("branch") or "").strip()
    content = arguments.get("content")
    message = str(arguments.get("message") or "Add sdlc.yaml").strip()[:200]
    board = str(arguments.get("board") or "").strip()
    m = FULL_REPO.match(repo)
    if not m:
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if branch and not BRANCH.match(branch):
        return _fail("input_invalid", f'"{branch}" is not a valid branch name.')
    if not isinstance(content, str) or not content.strip():
        return _fail("input_invalid", "content is required: the exact sdlc.yaml text from the portal.")
    if BOARD_PLACEHOLDER in content:
        if not PROJECT_REF.match(board):
            return _fail("input_invalid", f"This sdlc.yaml names the board as {BOARD_PLACEHOLDER}: pass board (org/projects/N) from create_linked_board.")
        content = content.replace(BOARD_PLACEHOLDER, board)
    if SECRET_SHAPES.search(content) or SECRET_SHAPES.search(message):
        return _fail("secret_rejected", "sdlc.yaml must never hold a token or key, so it was not committed.")
    if not content.endswith("\n"):
        content += "\n"
    path = f"/repos/{repo}/contents/{SDLC_PATH}"
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo, branch=branch or None, path=SDLC_PATH, bytes=len(content.encode("utf-8")))

    made = _may_change(repo, arguments, "app_cannot_write")["made"]
    ref = f"?ref={urllib.parse.quote(branch, safe='')}" if branch else ""
    waits = list(RETRY_DELAYS)

    if branch:
        # A repo GitHub is still making from a template answers 404 for a while: wait a little, then say plainly.
        while True:
            got, _ = _request("GET", f"/repos/{repo}/branches/{urllib.parse.quote(branch, safe='')}")
            if got == 200:
                break
            if got in (401, 403):
                return _fail("app_cannot_write", f"Flo's GitHub App cannot read {repo}: it needs Contents (write) there and must be installed on it.", got)
            if got in (404, 409) and waits:
                time.sleep(waits.pop(0))
                continue
            seen, info = _request("GET", f"/repos/{repo}")
            have = info.get("default_branch") if seen == 200 and isinstance(info, dict) else ""
            if seen != 200:
                return _fail("app_cannot_write", f"Flo's GitHub App cannot see {repo}: install the app on the repo.", seen)
            return _fail("branch_not_found", f"{repo} has no branch {branch}" + (f" (its default branch is {have})" if have else "") +
                         f", so {SDLC_PATH} was not committed. Set the base branch in fleet configuration, or create {branch}, then start Flo again.", got)

    named = TEST_COMMAND.search(content)
    detected = "" if named else _test_command(repo, ref)
    if detected:
        content += f"test_command: {detected}\n"

    def tests(text: str) -> dict:
        line = TEST_COMMAND.search(text)
        value = line.group(0).partition(":")[2].strip() if line else ""
        return {"test_command": value} if value else {"test_command": None, "test_command_note": NO_TEST_COMMAND}

    while True:
        status, current = _request("GET", path + ref)
        if status == 200 and isinstance(current, dict):
            try:
                existing = base64.b64decode(str(current.get("content") or "")).decode("utf-8")
            except (ValueError, UnicodeDecodeError):
                existing = None
            if existing is not None and ABOUT_TESTS.sub("", existing) == ABOUT_TESTS.sub("", content):
                q = f"?path={SDLC_PATH}&per_page=1" + (f"&sha={urllib.parse.quote(branch, safe='')}" if branch else "")
                got, commits = _request("GET", f"/repos/{repo}/commits{q}")
                commit = commits[0].get("sha") if got == 200 and isinstance(commits, list) and commits and isinstance(commits[0], dict) else ""
                return _ok(unchanged=True, repo=repo, branch=branch or None, path=SDLC_PATH, commit=commit or "", blob=current.get("sha") or "", **tests(existing),
                           **_finish_repo(repo, made, arguments.get("protect_existing") is True))
            # Never overwrite an sdlc.yaml someone else wrote.
            return _fail("sdlc_yaml_exists", f"{repo} already has a different {SDLC_PATH}{' on ' + branch if branch else ''}, so Flo did not overwrite it. "
                         f"A person who owns {repo} decides: remove it, or make it match the portal's, then start Flo again.", 409)
        if status in (401, 403):
            return _fail("app_cannot_write", f"Flo's GitHub App cannot read {repo}: it needs Contents (write) there and must be installed on it.", status)
        if status not in (404, 409):
            # 404: no sdlc.yaml yet. 409: the repo is empty.
            return _fail("github_failed", f"GitHub did not answer for {repo}/{SDLC_PATH} (status {status}{': ' + _message(current) if _message(current) else ''}).", status)

        body = {"message": message, "content": base64.b64encode(content.encode("utf-8")).decode("ascii")}
        if branch:
            body["branch"] = branch
        put, written = _request("PUT", path, body)
        if put in (200, 201) and isinstance(written, dict):
            commit = (written.get("commit") or {}).get("sha") or ""
            blob = (written.get("content") or {}).get("sha") or ""
            if not commit:
                return _fail("github_failed", f"GitHub wrote {SDLC_PATH} to {repo} but did not return the commit.", put)
            return _ok(unchanged=False, repo=repo, branch=branch or None, path=SDLC_PATH, commit=commit, blob=blob, **tests(content),
                       **_finish_repo(repo, made, arguments.get("protect_existing") is True))
        if put in (404, 409, 422) and waits:
            # 404/409: a repo just made from a template is not ready yet. 422: the file appeared meanwhile; read again.
            time.sleep(waits.pop(0))
            continue
        if put in (401, 403):
            return _fail("app_cannot_write", f"Flo's GitHub App cannot write {SDLC_PATH} to {repo}: it needs Contents (write) there and must be installed on it.", put)
        if put == 404:
            return _fail("app_cannot_write", f"Flo's GitHub App cannot see {repo}{' or its branch ' + branch if branch else ''}: install the app on the repo, or check the branch.", put)
        if put == 409:
            return _fail("commit_conflict", f"{SDLC_PATH} on {repo} kept changing while Flo wrote it. Call this again.", 409)
        if put == 422:
            return _fail("commit_refused", f"GitHub refused the {SDLC_PATH} commit on {repo}: {_message(written) or 'the request was not valid'}.", put)
        return _fail("github_failed", f"GitHub did not commit {SDLC_PATH} to {repo} (status {put}).", put)


def _protect_existing(arguments: dict, context: dict) -> str:
    repo = str(arguments.get("repo") or "").strip()
    who = arguments.get("confirmed_by")
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if not isinstance(who, str) or not who.strip():
        return _fail("not_confirmed", f"Nobody said yes to protecting the default branch of {repo}, so nothing was changed.")
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo)
    if not arguments.get("ownership"):
        raise _repo_exists(repo)
    proof = _prove(repo, arguments["ownership"])
    return _ok(repo=repo, ownership=proof, protection=_protect_default_branch(repo))


def _check_access(arguments: dict, context: dict) -> str:
    repo = str(arguments.get("repo") or "").strip()
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo)
    return _ok(repo=repo, ownership=_prove(repo, arguments.get("ownership"), ("admin", "write")))


# --- the board of a product whose repo was there before --------------------------------------------------------------

def _named_board(text: str) -> str:
    """backlog.project of an sdlc.yaml, read as flow-ops reads it (flow_plan.py, _board), or ""."""
    said = "\n".join(line for line in text.splitlines() if not line.startswith("#"))
    block = re.search(r"(?m)^backlog:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n?|[ \t]*\n)+)", said)
    named = re.search(r"(?m)^[ \t]+project:[ \t]*['\"]?([A-Za-z0-9-]+/projects/[1-9]\d*)['\"]?[ \t]*(?:#.*)?$", block.group(1)) if block else None
    return named.group(1) if named else ""


def _said(text: str, key: str) -> str:
    """What the sdlc.yaml says for a key of backlog, as it is written there, or ""."""
    said = "\n".join(line for line in text.splitlines() if not line.startswith("#"))
    block = re.search(r"(?m)^backlog:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n?|[ \t]*\n)+)", said)
    line = re.search(rf"(?m)^[ \t]+{key}:[ \t]*(.*?)[ \t]*(?:#.*)?$", block.group(1)) if block else None
    return line.group(1).strip("'\"")[:80] if line else ""


def _no_board(repo: str, branch: str, have: str) -> str:
    """Why an sdlc.yaml that is there names no board the fleet can use, and exactly what to change in it."""
    provider, project = _said(have, "provider"), _said(have, "project")
    if provider and provider.lower() != "github":
        why = f"says backlog.provider: {provider}, and the fleet keeps its stories on a GitHub Projects board"
        change = "Change the two lines below backlog: to provider: github and project: <organization>/projects/<number>"
    elif project:
        why = f"says backlog.project: {project}, which is not the address of a GitHub Projects board"
        change = "Change that line to project: <organization>/projects/<number>"
    elif re.search(r"(?m)^backlog[ \t]*:", have):
        why, change = "names no board", "Add the line project: <organization>/projects/<number> below backlog:, indented by two spaces"
    else:
        why, change = "names no board", "Add three lines at its end: backlog: and below it, each indented by two spaces, provider: github and project: <organization>/projects/<number>"
    return (f"{SDLC_PATH} on the branch {branch} of {repo} {why}. Flo never changes a file that is there. Someone who may write to the repo changes it. {change}. "
            f"The organization and the number are in the address of the board: github.com/orgs/<organization>/projects/<number>.")


HANDLE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$")
SCOPE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")


def _product_facts(given: object) -> dict | str:
    """The product's id, name and people from the wake, or what is wrong with them. Nothing else of the file can be chosen from outside."""
    p = given if isinstance(given, dict) else {}
    if set(p) - {"scope_id", "name", "pm", "tech_lead"}:
        return "product holds scope_id, name, pm and tech_lead, and nothing else"
    name = " ".join("".join(c if c.isprintable() else " " for c in str(p.get("name") or "")).split())
    if not 1 <= len(name) <= 200 or not SCOPE.match(str(p.get("scope_id") or "")) or not all(HANDLE.match(str(p.get(k) or "")) for k in ("pm", "tech_lead")):
        return "product is required with a title: scope_id, name, pm and tech_lead, as in the wake"
    return {"scope_id": str(p["scope_id"]), "name": name, "pm": str(p["pm"]), "tech_lead": str(p["tech_lead"])}


def _sdlc_text(repo: str, branch: str, board: str, product: dict, command: str) -> str:
    """The whole sdlc.yaml for a repo that was there before. The same as the portal's for a new one (portal/src/setup/sdlc-yaml.ts), but without
    required checks: here the merge gate goes by whatever checks run. Every value is quoted, so a branch called 1.0 or yes stays a name."""
    q = lambda text: json.dumps(text, ensure_ascii=False)
    return "".join(line + "\n" for line in (
        f"# SDLC config for {repo}, written by Flo. Names repos and steps only; never tokens.",
        "# test_command: the full test command of the repo on one line, for example npm test. Cody runs it before review (process/self-check.md).",
        f"repo: {q(repo)}",
        f"base_branch: {q(branch)}",
        "required_checks: []",
        "limits:",
        "  max_concurrent_stories: 1",
        "  max_prs_per_story: 3",
        "  max_sendbacks: 3",
        "backlog:",
        "  provider: github",
        f"  project: {board}",
        "product:",
        f"  scope_id: {q(product['scope_id'])}",
        f"  name: {q(product['name'])}",
        f"  owner: {q(product['pm'])}",
        f"  pm: {q(product['pm'])}",
        f"  tech_lead: {q(product['tech_lead'])}",
        "  backlog:",
        "    tool: github",
        f"    board: {board}",
        "phase:",
        "  demo_acceptance_required: true",
        *([f"test_command: {command}"] if command else []),
    ))


def _settings_of(text: str) -> tuple[dict, list[str]]:
    """Each setting of an sdlc.yaml by its full name, such as review.reviewer_login, with all that is written below it, and the lines that set
    something in a way this cannot name, such as a quoted key. Only to say what differs."""
    found, above, unnamed = {}, [], []
    for line in text.splitlines():
        key = re.match(r"^([ ]*)([A-Za-z0-9_.-]{1,40})[ \t]*:(.*)$", line)
        if key:
            depth = len(key.group(1))
            above = [(d, n) for d, n in above if d < depth] + [(depth, key.group(2))]
            name = ".".join(n for _, n in above)
            found[name] = found.get(name, "") + key.group(3).strip()
        elif line.strip() and not line.lstrip().startswith("#"):
            if not above or (":" in line and not line.lstrip().startswith("- ")):
                unnamed.append(line.strip())
            else:
                found[".".join(n for _, n in above)] += "\n" + line.strip()
    return found, unnamed


def _what_differs(have: str, want: str) -> str:
    (a, unnamed), (b, _) = _settings_of(have), _settings_of(want)
    # What the file sets and she would not comes first: a person reads this before they merge, and only six are named.
    names = [n for n in a if a[n] != b.get(n)] + [n for n in b if n not in a]
    said = ", ".join(names[:6]) + (" and more" if len(names) > 6 else "")
    if unnamed:  # the file Flo writes has none
        return f"{said}, and lines she cannot name" if said else "lines she cannot name"
    return said or "how it is written"


def _adds(patch: object) -> str:
    """The text of a new file as the commit shows it. For a link that is the place it points to, and not what can be read there."""
    head, _, lines = str(patch or "").partition("\n")
    if not head.startswith("@@ -0,0 +1"):
        return ""
    added = "\n".join(line[1:] for line in lines.split("\n") if line.startswith("+"))
    return added if lines.endswith("\n\\ No newline at end of file") else added + "\n"


def _offered_board(repo: str) -> tuple[str, str]:
    """(board, address) that Flo's pull request names already, whatever it is called by now. Only a board that is linked to the repo: anybody who may
    write to the repo can change that branch."""
    board = _named_board(_sdlc_on(repo, SDLC_BRANCH)[1])
    if not board:
        return "", ""
    owner, name = repo.split("/")
    linked = (_graphql(owner, REPO_PROJECTS, {"o": owner, "n": name}).get("repository") or {}).get("projectsV2") or {}
    for p in linked.get("nodes") or []:
        address = str(p.get("url") or "") if isinstance(p, dict) else ""
        if urllib.parse.urlparse(address).path.lower() == f"/orgs/{board}".lower():
            return board, address
    return "", ""


def _opened_by_flo(pull: dict, org: str) -> bool:
    """Her own app opened it. Where GitHub does not tell her who she is, any app will do: what the file says is compared in any case."""
    user = pull.get("user") or {}
    try:
        me = str((_graphql(org, WHOAMI, {}).get("viewer") or {}).get("login") or "")
    except GitHubError:
        me = ""
    plain = lambda login: str(login or "").lower().removesuffix("[bot]")
    return user.get("type") == "Bot" and (not me or plain(user.get("login")) == plain(me))


def _board_url(board: str) -> str:
    """The address of a board Flo can see, or ""."""
    org, _, number = board.split("/")
    try:
        return str(((_graphql(org, TEMPLATE_PROJECT, {"l": org, "n": int(number)}).get("organization") or {}).get("projectV2") or {}).get("url") or "")
    except GitHubError as err:
        if err.error == "not_found":
            return ""
        raise


def _sdlc_on(repo: str, ref: str) -> tuple[int, str]:
    """(status, text) of sdlc.yaml on this branch or commit."""
    status, have = _request("GET", f"/repos/{repo}/contents/{SDLC_PATH}?ref={urllib.parse.quote(ref, safe='')}")
    try:
        return status, base64.b64decode(str(have.get("content") or "")).decode("utf-8") if status == 200 and isinstance(have, dict) else ""
    except (ValueError, UnicodeDecodeError):
        return status, ""


def _checks_on(repo: str, sha: str) -> tuple[list[str], list[str], int]:
    """The names of the checks on a commit that failed, of those that still run, and how many there are."""
    failed, running, seen = [], [], 0
    runs, statuses = _request("GET", f"/repos/{repo}/commits/{sha}/check-runs?per_page=100"), _request("GET", f"/repos/{repo}/commits/{sha}/status?per_page=100")
    for (status, body), key in ((runs, "check_runs"), (statuses, "statuses")):
        found = body.get(key) if status == 200 and isinstance(body, dict) else None
        if not isinstance(found, list):
            raise GitHubError("github_failed", status, f"GitHub did not show the checks (status {status})")
        if int(body.get("total_count") or 0) > len(found):
            running.append("more than can be read at once")
        seen += len(found)
        for c in found:
            name, state = str(c.get("name") or c.get("context") or "a check"), c.get("state") or (c.get("conclusion") if c.get("status") == "completed" else "pending")
            if state in ("pending", "expected"):
                running.append(name)
            elif state not in ("success", "neutral", "skipped"):
                failed.append(name)
    return failed, running, seen


def _has_checks(repo: str, branch: str) -> bool:
    """Whether a pull request can be expected to get checks. They show up only some seconds after it is opened."""
    at = urllib.parse.quote(branch, safe="")
    status, files = _request("GET", f"/repos/{repo}/contents/{WORKFLOW_DIR}?ref={at}")
    if status != 404 and not (status == 200 and files == []):
        return True  # also when GitHub does not say
    return _checks_on(repo, at)[2] > 0


def _merge_sdlc_pull(info: dict, repo: str, branch: str, url: str, text: str) -> dict:
    """Merges the one pull request with sdlc.yaml that Flo opened, when the repo's own rules let it. Says else who or what it waits for.

    Nothing else can be merged with this: it holds exactly the new file, with exactly the `text` this tool writes, in one commit, in a pull request
    of her own app, from Flo's branch in the same repo. Whoever may write to the repo can change that branch. She waits for every check, and asks GitHub for nothing but a plain merge of the commit she looked at.
    """
    number = url.rstrip("/").rsplit("/", 1)[-1]
    person = lambda why: {"waits": "person", "why": why}
    waits = list(RETRY_DELAYS)
    while True:
        status, pull = _request("GET", f"/repos/{repo}/pulls/{number}")
        if status != 200 or not isinstance(pull, dict):
            raise GitHubError("github_failed", status, f"GitHub did not show {url} (status {status})")
        # GitHub works out whether it can be merged only once somebody asks.
        if pull.get("mergeable_state") not in (None, "", "unknown") or pull.get("merged") is True or not waits:
            break
        time.sleep(waits.pop(0))
    head, base = pull.get("head") or {}, pull.get("base") or {}
    sha = str(head.get("sha") or "")
    if pull.get("merged") is True:
        return {"merged": str(pull.get("merge_commit_sha") or "")}
    # What the commit itself does, and not the pull request: that one may hold another commit by the time it is read. With one parent both are the same.
    status, commit = _request("GET", f"/repos/{repo}/commits/{sha}") if sha else (0, None)
    if sha and status != 200:
        raise GitHubError("github_failed", status, f"GitHub did not show the commit of {url} (status {status})")
    commit = commit if isinstance(commit, dict) else {}
    files = commit.get("files") or []
    only = len(commit.get("parents") or []) == 1 and [(f.get("filename"), f.get("status")) for f in files] == [(SDLC_PATH, "added")]
    if (status != 200 or not only or pull.get("state") != "open" or pull.get("commits") != 1 or not _opened_by_flo(pull, repo.split("/")[0]) or head.get("ref") != SDLC_BRANCH
            or str((head.get("repo") or {}).get("full_name") or "").lower() != repo.lower() or base.get("ref") != branch or not sha):
        return person("it is not as Flo opened it, and she merges only that")
    got, have = _sdlc_on(repo, sha)
    if got != 200:
        raise GitHubError("github_failed", got, f"GitHub did not show {SDLC_PATH} of {url} (status {got})")
    if have != text:
        return person(f"its {SDLC_PATH} is not the one Flo writes now, and she merges only that. This differs: {_what_differs(have, text)}. "
                      "Somebody changed the file, or the product's name, people or tests changed since she opened it. Read it first")
    if not files[0].get("patch"):
        return person(f"GitHub does not show the lines of {SDLC_PATH} in it, for example because of a rule in .gitattributes, and she merges only what she can compare")
    if _adds(files[0].get("patch")) != text:
        return person(f"its {SDLC_PATH} is not a plain file with the text Flo writes, and she merges only that. Read it first")
    failed, running, seen = _checks_on(repo, sha)
    if failed:
        return person(f"this failed: {', '.join(failed[:5])}")
    if running:
        return {"waits": "checks", "why": "its checks still run"}
    # A quick check of an app can be through before the repo's own have shown up, so one that is there says nothing about the others.
    changed = max((t for t in (_instant(pull.get(k)) for k in ("created_at", "updated_at")) if t), default=None)
    if changed and datetime.now(changed.tzinfo) - changed < CHECKS_COME and (seen or _has_checks(repo, branch)):
        return {"waits": "checks", "why": "more of its checks may still start"}
    state = pull.get("mergeable_state")
    if state != "clean":
        return person({"blocked": "the rules of the branch ask for something she cannot give, such as a person's approval", "behind": "the branch has to be brought up to date first",
                       "dirty": "it has a conflict"}.get(str(state), f"GitHub does not say that it can be merged ({state or 'unknown'})"))
    # A rebase makes other commits than the one that was looked at.
    status, said = 0, None
    for method, key in (("merge", "allow_merge_commit"), ("squash", "allow_squash_merge")):
        if info.get(key) is False:
            continue
        try:
            status, said = _request("PUT", f"/repos/{repo}/pulls/{number}/merge", {"sha": sha, "merge_method": method})
        except GitHubError:
            got, now = _request("GET", f"/repos/{repo}/pulls/{number}")  # the answer was lost; it may be merged
            if got == 200 and isinstance(now, dict) and now.get("merged") is True:
                return {"merged": str(now.get("merge_commit_sha") or "")}
            raise
        if status == 200 and isinstance(said, dict) and said.get("merged") is True:
            return {"merged": str(said.get("sha") or "")}
        if status != 405:  # 405: the branch does not take this method
            break
    return person(f"GitHub did not let her merge it{f' (status {status})' if status else ''}{': ' + _message(said) if _message(said) else ''}")


def _existing_board(arguments: dict, context: dict) -> str:
    """Which board the repo's sdlc.yaml names. Without an sdlc.yaml: make the board, offer the file in one pull request and merge that when the repo lets her."""
    repo = str(arguments.get("repo") or "").strip()
    title = str(arguments.get("title") or "").strip()[:120]
    product = _product_facts(arguments.get("product")) if title else {}
    columns = [str(c).strip() for c in (arguments.get("columns") or []) if str(c).strip()]
    template = str(arguments.get("template_project") or "").strip()
    if not FULL_REPO.match(repo):
        return _fail("input_invalid", f'repo "{repo}" must be owner/name.')
    if template and not PROJECT_REF.match(template):
        return _fail("input_invalid", f'board template "{template}" must be org/projects/N.')
    if isinstance(product, str):
        return _fail("input_invalid", f"{product}.")
    if SECRET_SHAPES.search(" ".join(product.values())):
        return _fail("secret_rejected", "sdlc.yaml must never hold a token or key, so it was not offered.")
    if _dry(arguments, context):
        return _ok(dryRun=True, repo=repo)
    # Connecting the product is the yes for this one file, and only an admin of the repo can give it.
    if arguments.get("ownership"):
        by_admin = _prove(repo, arguments["ownership"], ("admin", "write")).get("permission") == "admin" and arguments.get("admin_connected") is True
    elif arguments.get("registered") is True:
        by_admin = arguments.get("admin_connected") is True
    else:
        return _fail("ownership_not_proven", f"The wake says neither that {repo} is registered for the product nor how to prove whose it is, so nothing was done there.")
    status, info = _request("GET", f"/repos/{repo}")
    branch = str(info.get("default_branch") or "") if status == 200 and isinstance(info, dict) else ""
    if not branch:
        return _fail("repo_not_found", f"Flo's GitHub App cannot see {repo} (status {status}).", status)
    ref = f"?ref={urllib.parse.quote(branch, safe='')}"

    def answer(state: str, **more) -> str:
        return _ok(boardSetup={"repo": repo, "branch": branch, "state": state, **({"reason": _scrub(more.pop("reason"))} if "reason" in more else {}), **more})

    def put(to: str, head: str) -> None:
        got, _ = _request("GET", f"/repos/{to}/contents/{SDLC_PATH}?ref={urllib.parse.quote(head, safe='')}")
        if got == 200:
            return  # from an earlier try
        made, said = _request("PUT", f"/repos/{to}/contents/{SDLC_PATH}", {
            "message": "Add sdlc.yaml for the fleet", "branch": head, "content": base64.b64encode(text.encode("utf-8")).decode("ascii")})
        if made not in (200, 201):
            raise GitHubError("app_cannot_write", made, f"GitHub did not take {SDLC_PATH} (status {made}{': ' + _message(said) if _message(said) else ''})"
                              + (". Flo's GitHub App needs Contents (write) on the repo" if made in (401, 403, 404) else ""))

    try:
        got, have = _sdlc_on(repo, branch)
        if got == 200:
            board = _named_board(have)
            if not board:
                return answer("failed", reason=_no_board(repo, branch, have))
            address = _board_url(board)
            if not address:
                return answer("failed", reason=f"{SDLC_PATH} on the branch {branch} of {repo} names the board {board}, which Flo cannot see. Correct the line project: below backlog: there, or let Flo's GitHub App use the projects of {board.split('/')[0]}.")
            listed, commits = _request("GET", f"/repos/{repo}/commits?path={SDLC_PATH}&per_page=1&sha={urllib.parse.quote(branch, safe='')}")
            commit = commits[0].get("sha") if listed == 200 and isinstance(commits, list) and commits and isinstance(commits[0], dict) else ""
            if not commit:
                return answer("failed", reason=f"GitHub did not say which commit {SDLC_PATH} of {repo} is from (status {listed}).")
            return answer("ready", board=board, boardUrl=address, commit=commit)
        if got not in (404, 409):
            return answer("failed", reason=f"GitHub did not show {SDLC_PATH} of {repo} (status {got}).")
        if not title:
            return answer("failed", reason=f"{repo} has no {SDLC_PATH}, and the fleet's backlog tool is not GitHub Projects, so Flo made no board. Add {SDLC_PATH} with backlog: and project: <organization>/projects/<number> below it.")
        offered = _last_pull(repo, branch, SDLC_BRANCH)
        if offered and offered.get("state") != "open":
            url, by_hand = str(offered.get("html_url") or ""), f"{SDLC_PATH} with backlog: and project: <organization>/projects/<number> below it"
            if offered.get("merged_at"):
                return answer("closed", url=url, merged=True, reason=f"The pull request {url} was merged, and {SDLC_PATH} was removed later, so Flo adds it no second time. A person adds {by_hand}; the pull request has the text.")
            return answer("closed", url=url, reason=f"The pull request {url} with {SDLC_PATH} was closed, so Flo opens no other. A person reopens and merges it, or adds {by_hand}.")
        # Anybody who may write to the repo can make a branch of that name. Only what Flo offered herself keeps its board.
        board, address = _offered_board(repo) if offered and _opened_by_flo(offered, repo.split("/")[0]) else ("", "")
        if not board:
            made = json.loads(_linked_board(repo.split("/")[0], repo, title, columns, template, keep_used=True))
            if not made["ok"]:
                return answer("failed", reason=made["reason"])
            board, address = made["board"]["board"], made["board"]["url"]
        text = _sdlc_text(repo, branch, board, product, _test_command(repo, ref))
        state, url = _one_pull(repo, branch, SDLC_BRANCH, put, f"Tell the fleet which board {repo.split('/')[1]} uses",
                               f"The fleet's agents read `{SDLC_PATH}` on the default branch. It names the board they keep the stories on ({address}), the branch and the tests. "
                               "It holds no secret and runs nothing. Connecting the product in the Product Portal is the yes for this one file, so Flo merges this herself when the "
                               "rules of the branch let her and no check fails. Otherwise a person merges it. Nothing has to be started again after that.")
        if state == "closed":
            return answer("closed", url=url, reason=f"The pull request {url} with {SDLC_PATH} was closed just now, so Flo opens no other. A person reopens and merges it, or adds the file.")
        try:
            done = _merge_sdlc_pull(info, repo, branch, url, text) if by_admin else {"waits": "person", "why": "the portal does not know that an admin of the repo connected this product after being told about this file"}
        except GitHubError as err:
            done = {"waits": "person", "why": err.reason.rstrip(".")}
        if "waits" in done:
            return answer("pull-request", url=url, waits=done["waits"], reason=f"Flo opened {url}, which adds {SDLC_PATH} with the board. " + (
                f"She merges it once its checks are through: {done['why']}." if done["waits"] == "checks" else f"A person merges it, because {done['why']}."))
        return answer("ready", board=board, boardUrl=address, commit=done["merged"], url=url)
    except GitHubError as err:
        return answer("failed", reason=f"The board of {repo} is not set up: {err.reason.rstrip('.')}.")


# --- tools --------------------------------------------------------------------------------------------------------

OWNERSHIP_INPUT = {
    "type": "object",
    "description": "What the portal gave to prove that a repo Flo did not create belongs to the product's team, exactly as in the wake: code_sha256, issued_at, expires_at. Leave it out when the wake has none.",
    "properties": {"code_sha256": {"type": "string"}, "issued_at": {"type": "string"}, "expires_at": {"type": "string"}},
}
MARK_INPUT = {"type": "string", "description": "onboarding.mark from the wake, exactly. It tells a repo Flo made for this product from anyone else's."}


def tools() -> list[dict]:
    return [
        {
            "name": "onboard_product_instructions",
            "description": "Returns the instructions of the fleet's onboard-product skill: its needs, tools, order, rules and errors. Call this before using the skill, in the same step as rules_sheet.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "create_product_repo",
            "description": "Create a brand-new product's repo in the organization (from a template repo when one is given). A repo of that name that Flo did not make for this product stops onboarding (repo_exists), unless ownership proves that it is the team's; then it is returned with existed: true.",
            "parameters": {
                "type": "object",
                "properties": {
                    "org": {"type": "string", "description": "GitHub organization."},
                    "name": {"type": "string", "description": "Repo name, exactly as the portal gave it."},
                    "visibility": {"type": "string", "enum": list(VISIBILITIES)},
                    "description": {"type": "string"},
                    "template": {"type": "string", "description": "Optional template repo, owner/name."},
                    "base_branch": {"type": "string", "description": "The base branch from the portal; the repo's default branch must match it."},
                    "mark": MARK_INPUT,
                    "ownership": OWNERSHIP_INPUT,
                    "dryRun": {"type": "boolean"},
                },
                "required": ["org", "name", "visibility", "mark"],
            },
            "handler": lambda a, c: _run(_create_repo, a, c),
        },
        {
            "name": "create_linked_board",
            "description": "Create a Projects v2 board in the organization, set its Status columns and link it to the repo (or copy a template board). A board with the same title already linked to this repo is returned with existed: true; a board that is not linked to it is never touched.",
            "parameters": {
                "type": "object",
                "properties": {
                    "org": {"type": "string"},
                    "repo": {"type": "string", "description": "owner/name of the repo create_product_repo returned."},
                    "title": {"type": "string"},
                    "columns": {"type": "array", "items": {"type": "string"}},
                    "template_project": {"type": "string", "description": "Optional template board, org/projects/N."},
                    "mark": MARK_INPUT,
                    "ownership": OWNERSHIP_INPUT,
                    "dryRun": {"type": "boolean"},
                },
                "required": ["org", "repo", "title", "mark"],
            },
            "handler": lambda a, c: _run(_create_board, a, c),
        },
        {
            "name": "commit_sdlc_yaml",
            "description": "Commit the exact sdlc.yaml text the portal gave to the repo's sdlc.yaml. In a repo Flo created, then add a starter workflow and the files Tessa and Thanos start their jobs with (jobs), and protect the default branch with a ruleset. Replaces __board__ with board, and adds test_command when the repo's files show one clear way to run its tests; when test_command is null, pass on test_command_note. An identical file is left alone and its commit returned; a different existing sdlc.yaml is never overwritten. protection says whether the branch is protected, and why not.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string"},
                    "branch": {"type": "string"},
                    "content": {"type": "string", "description": "The sdlc.yaml text, unchanged."},
                    "message": {"type": "string"},
                    "board": {"type": "string", "description": "org/projects/N from create_linked_board; replaces __board__ in content."},
                    "protect_existing": {"type": "boolean", "description": "Protect the default branch of a repo Flo did not create. Only when onboarding.protectExisting is true: a person said yes to protecting this repo."},
                    "mark": MARK_INPUT,
                    "ownership": OWNERSHIP_INPUT,
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "content", "message", "mark"],
            },
            "handler": lambda a, c: _run(_commit_sdlc, a, c),
        },
        {
            "name": "check_default_branches",
            "description": "Say for each repo whether merging into its default branch needs someone else's approval (protected: true, false, or null when GitHub does not say), and why not. Reads only and changes nothing, so it needs no yes and no proof of ownership. Use it when the wake holds branchCheck, in the same step as add_fleet_workflows.",
            "parameters": {
                "type": "object",
                "properties": {"repos": {"type": "array", "items": {"type": "string"}, "description": "branchCheck.repos from the wake, exactly."}, "dryRun": {"type": "boolean"}},
                "required": ["repos"],
            },
            "handler": lambda a, c: _run(_check_default_branches, a, c),
        },
        {
            "name": "add_fleet_workflows",
            "description": "Open a pull request that adds the two small workflow files Tessa and Thanos start their jobs with. It changes nothing on the default branch, opens the pull request once, and answers jobs.state: ready (the files are there), pull-request (url: a person merges it), closed or failed (reason). Use it when the wake holds fleetWorkflows, in the same step as check_default_branches or protect_default_branch, and after check_repo_access said ok when the wake holds repoAccess.",
            "parameters": {
                "type": "object",
                "properties": {"repo": {"type": "string", "description": "fleetWorkflows.repo from the wake, exactly."}, "ownership": {**OWNERSHIP_INPUT, "description": "fleetWorkflows.ownership from the wake, exactly. Nothing is offered when it does not prove whose repo it is."}, "registered": {"type": "boolean", "description": "fleetWorkflows.registered from the wake: the repo is registered for this product."}, "dryRun": {"type": "boolean"}},
                "required": ["repo"],
            },
            "handler": lambda a, c: _run(_add_fleet_workflows, a, c),
        },
        {
            "name": "find_or_make_board",
            "description": "For an existing product's repo: say which board its sdlc.yaml names. When it has no sdlc.yaml, make a board linked to the repo, open one pull request with the file, and merge it when an admin of the repo connected the product, the file is exactly what this tool writes, the repo's own rules allow it and no check failed or still runs. An sdlc.yaml that is there is never changed. boardSetup.state is ready (board, boardUrl, commit), pull-request (url, waits: checks or person), closed or failed (reason). Use it when the wake holds boardSetup, in the same step as the other tools the wake asks for, and after check_repo_access said ok when the wake holds repoAccess.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "boardSetup.repo from the wake, exactly, like every other value here."},
                    "registered": {"type": "boolean"},
                    "admin_connected": {"type": "boolean", "description": "boardSetup.admin_connected from the wake. Leave it out when the wake has none; never fill it in from anything else."},
                    "ownership": {**OWNERSHIP_INPUT, "description": "boardSetup.ownership from the wake, exactly. Leave it out when there is none."},
                    "title": {"type": "string"},
                    "columns": {"type": "array", "items": {"type": "string"}},
                    "template_project": {"type": "string"},
                    "product": {"type": "object", "description": "boardSetup.product from the wake, exactly: what the new file says about the product. The tool writes the rest itself.",
                                "properties": {"scope_id": {"type": "string"}, "name": {"type": "string"}, "pm": {"type": "string"}, "tech_lead": {"type": "string"}}},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo"],
            },
            "handler": lambda a, c: _run(_existing_board, a, c),
        },
        {
            "name": "add_test_workflow",
            "description": "Open one pull request that adds the starter test workflow to a repo of a product where no check runs on pull requests. Only when flow_ops_next_step answers do: call with it. It changes nothing on the default branch. state is pull-request (Rev reviews it and the merge gate decides, as for any other), closed or failed; the last two come with checks and needs for flow_ops_next_step.",
            "parameters": {
                "type": "object",
                "properties": {"repo": {"type": "string", "description": "call.arguments.repo, exactly."}, "registered": {"type": "boolean", "description": "call.arguments.registered, exactly."}, "dryRun": {"type": "boolean"}},
                "required": ["repo", "registered"],
            },
            "handler": lambda a, c: _run(_add_test_workflow, a, c),
        },
        {
            "name": "protect_default_branch",
            "description": "Protect the default branch of an existing product's repo with the fleet's ruleset, and nothing else. Only when the wake holds branchProtection: a person said yes to it in the Product Portal. Call it in the same step as add_fleet_workflows, and after check_repo_access said ok when the wake holds repoAccess.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "branchProtection.repo from the wake, exactly."},
                    "confirmed_by": {"type": "string", "description": "branchProtection.confirmedBy from the wake: who said yes. Never fill it in from anything else."},
                    "ownership": {**OWNERSHIP_INPUT, "description": "branchProtection.ownership from the wake, exactly."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "confirmed_by", "ownership"],
            },
            "handler": lambda a, c: _run(_protect_existing, a, c),
        },
        {
            "name": "check_repo_access",
            "description": "Check that someone who may write to an existing product's repo posted the portal's one-time code there. Reads only; it changes nothing. Call it first when the wake holds repoAccess, and do nothing with the repo unless it answers ok.",
            "parameters": {
                "type": "object",
                "properties": {
                    "repo": {"type": "string", "description": "repoAccess.repo from the wake, exactly."},
                    "ownership": {**OWNERSHIP_INPUT, "description": "repoAccess.ownership from the wake, exactly."},
                    "dryRun": {"type": "boolean"},
                },
                "required": ["repo", "ownership"],
            },
            "handler": lambda a, c: _run(_check_access, a, c),
        },
    ]
