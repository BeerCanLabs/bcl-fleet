"""GitHub reads for the fleet's gate tools, through the access/ factory adapter (access/adapters/factory/README.md).

Every call goes to `$GITHUB_BASE_URL` (the factory's gatekeeper-egress) with the run token. The egress puts the agent's
own GitHub App token on it, so no tool here holds a GitHub credential. Only GET is used: a gate reads, it never writes.
A read that fails, or that GitHub cut short, raises GateReadError and the gate holds.
"""
from __future__ import annotations

import base64
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from fleet_markers import is_int
from fleet_retry import read_again

TIMEOUT_SECONDS = 20
MAX_PAGES = 30
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}")
PASSED = ("success", "neutral", "skipped")


class GateReadError(Exception):
    def __init__(self, error: str, reason: str):
        super().__init__(reason)
        self.error = error
        self.reason = reason


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the run token to another host, so it is an answer the gate does not accept."""

    def redirect_request(self, *args, **kwargs):
        return None


def _request(path: str) -> tuple[int, object]:
    base = (os.environ.get("GITHUB_BASE_URL") or "").strip().rstrip("/")
    token = (os.environ.get("FACTORY_RUN_TOKEN") or "").strip()
    if not base or not token:
        raise GateReadError("github_not_configured", "This agent has no GitHub route: GITHUB_BASE_URL or FACTORY_RUN_TOKEN is not set.")
    req = urllib.request.Request(base + path, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "fleet-gate",
    })

    def once(timeout: float) -> tuple[int, bytes | None]:
        try:
            with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, None

    try:
        status, raw = read_again(once, TIMEOUT_SECONDS)
    except (urllib.error.URLError, http.client.HTTPException, OSError):
        raise GateReadError("github_unreachable", "GitHub could not be reached through the factory. Try again in a moment.") from None
    if raw is None:
        return status, None
    try:
        return status, json.loads(raw.decode("utf-8"))
    except ValueError:
        raise GateReadError("github_failed", f"GitHub's answer for {path.split('?')[0]} is not JSON") from None


def answer(fn, *args, dry: bool = False, plan: dict | None = None) -> str:
    """Runs one gate for a tool: JSON with ok true, or ok false with an error code. A gate that failed never passes."""
    if dry:
        return json.dumps({"ok": True, "dryRun": True, **(plan or {})})
    try:
        return json.dumps({"ok": True, **fn(*args)}, ensure_ascii=False)
    except GateReadError as err:
        return json.dumps({"ok": False, "error": err.error, "reason": err.reason})


def is_dry(arguments: dict, context: dict) -> bool:
    return bool((context or {}).get("dryRun") or (arguments or {}).get("dryRun"))


def rec(value) -> dict:
    return value if isinstance(value, dict) else {}


def text(value) -> str:
    return value if isinstance(value, str) else ""


def records(value) -> list[dict]:
    return [rec(v) for v in value] if isinstance(value, list) else []


def same_login(a: str, b: str) -> bool:
    return a != "" and a.lower() == b.lower()


def segment(value: str) -> str:
    return urllib.parse.quote(value, safe="!'()*")


def read(path: str, missing: tuple[int, ...] = ()):
    status, body = _request(path)
    if status == 200:
        return body
    if status in missing:
        return None
    raise GateReadError("github_failed", f"GitHub answered {status} for {path.split('?')[0]}")


def read_all(path: str, key: str | None = None) -> list[dict]:
    out: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        body = read(f"{path}?per_page=100&page={page}")
        items = rec(body).get(key) if key else body
        if not isinstance(items, list):
            raise GateReadError("github_failed", f"GitHub's answer for {path} is not a list")
        out += [rec(i) for i in items]
        if len(items) < 100:
            return out
    raise GateReadError("incomplete_read", f"{path} has more than {MAX_PAGES * 100} entries")


def read_file(path: str) -> str | None:
    """Text of a contents response, or None when there is no such file."""
    content = rec(read(path, (404,))).get("content")
    if not isinstance(content, str):
        return None
    try:
        return base64.b64decode(content).decode("utf-8", errors="replace")
    except ValueError:
        raise GateReadError("github_failed", f"GitHub's answer for {path.split('?')[0]} is not a readable file") from None


# --- pull request -------------------------------------------------------------------------------------------------

def read_pull(repo, pr) -> dict:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(pr) or pr < 1:
        raise GateReadError("input_invalid", "repo must be owner/name and pr a number")
    p = rec(read(f"/repos/{repo}/pulls/{int(pr)}"))
    base = rec(p.get("base"))
    facts = {
        "number": int(pr), "repo": repo, "state": text(p.get("state")), "draft": p.get("draft") is True,
        "head": text(rec(p.get("head")).get("sha")), "base": text(base.get("ref")), "author": text(rec(p.get("user")).get("login")),
        "default_branch": text(rec(base.get("repo")).get("default_branch")), "changed_files": p.get("changed_files"),
        "body": text(p.get("body")), "user": rec(p.get("user")),
    }
    if not all(facts[k] for k in ("head", "base", "author", "default_branch")):
        raise GateReadError("github_failed", f"GitHub's answer for {repo}#{int(pr)} is incomplete")
    return facts


def may_write(repo: str, login: str) -> bool:
    """Whether GitHub says this person may write to the repo."""
    access = rec(read(f"/repos/{repo}/collaborators/{segment(login)}/permission", (404,)))
    return access.get("permission") in ("admin", "write")


def assert_same_head(pull: dict) -> None:
    """GitHub lists files and reviews for the head of the moment, so a head that moved while reading voids the answer."""
    if read_pull(pull["repo"], pull["number"])["head"] != pull["head"]:
        raise GateReadError("head_moved", "the head changed while the pull request was read")


# --- settings: sdlc.yaml on the default branch ----------------------------------------------------------------------

_KEY = re.compile(r"""(['"]?)([A-Za-z0-9_-]+)\1\s*:(?:\s+(.*))?""")


def _scalar(raw: str, where: str) -> str:
    raw = raw.strip()
    if raw[:1] in ("'", '"'):
        end = raw.find(raw[0], 1)
        rest = raw[end + 1:].strip() if end > 0 else "?"
        if end < 0 or "\\" in raw[:end] or (rest and not rest.startswith("#")):
            raise GateReadError("settings_unreadable", f"sdlc.yaml: {where} is not a plain value")
        return raw[1:end]
    value = re.split(r"(?:^|\s)#", raw, maxsplit=1)[0].strip()
    if value[:1] in ("&", "*", "!", "|", ">", "{", "[", "%", "@", "`") or ": " in value:
        raise GateReadError("settings_unreadable", f"sdlc.yaml: {where} is not a plain value")
    return "" if value in ("null", "~", "Null", "NULL") else value


def _items(raw: str, where: str) -> list[str]:
    raw = raw.strip()
    close = raw.rfind("]")
    tail = raw[close + 1:].strip()
    if close < 0 or (tail and not tail.startswith("#")):
        raise GateReadError("settings_unreadable", f"sdlc.yaml: {where} is not a one-line list")
    # A quoted name that holds a comma is cut here, and _scalar refuses the half without its closing quote.
    return [_scalar(part, where) for part in raw[1:close].split(",") if part.strip()]


def parse_settings(source: str) -> dict:
    """The few keys the gates use: top-level required_checks, review.reviewer_login and deploy.*.

    The factory gives a skill the standard library only, so this reads those keys and nothing else. A value for one of
    them in a YAML form it does not know is an error, never a guess.
    """
    out: dict = {"required_checks": [], "review": {}, "deploy": {}}
    section = None
    seen: set[str] = set()
    indent = 0
    for line in source.splitlines():
        body = line.strip()
        if not body or body.startswith("#"):
            continue
        depth = len(line) - len(line.lstrip(" "))
        if depth == 0 and not (section == "required_checks" and body.startswith("- ")):
            section, indent = None, 0
            m = _KEY.fullmatch(body)
            if not m or m.group(2) not in out:
                continue
            section, rest = m.group(2), (m.group(3) or "").strip()
            if section in seen:
                raise GateReadError("settings_unreadable", f"sdlc.yaml names {section} twice")
            seen.add(section)
            if rest.startswith("#"):
                rest = ""
            if not rest:
                continue
            if section == "required_checks" and rest.startswith("["):
                out[section] = _items(rest, section)
            elif _scalar(rest, section):
                raise GateReadError("settings_unreadable", f"sdlc.yaml: {section} has an unexpected form")
            section = None
        elif section == "required_checks":
            if not body.startswith("- "):
                raise GateReadError("settings_unreadable", "sdlc.yaml: required_checks is not a list of names")
            out[section].append(_scalar(body[2:], section))
        elif section:
            indent = indent or depth
            if depth != indent:
                continue
            m = _KEY.fullmatch(body)
            if not m:
                raise GateReadError("settings_unreadable", f"sdlc.yaml: {section} has an unexpected form")
            if m.group(2) in ("reviewer_login", "repo", "pin_path", "source_repo", "source_branch"):
                out[section][m.group(2)] = _scalar(m.group(3) or "", f"{section}.{m.group(2)}")
    return out


def read_settings(repo: str, default_branch: str) -> dict:
    """Gate settings of a repo, from sdlc.yaml on its default branch and never from the pull request."""
    raw = parse_settings(read_file(f"/repos/{repo}/contents/sdlc.yaml?ref={segment(default_branch)}") or "")
    deploy = raw["deploy"]
    return {
        "reviewer_login": raw["review"].get("reviewer_login", ""), "required_checks": raw["required_checks"],
        "deploy_repo": deploy.get("repo", ""), "pin_path": deploy.get("pin_path", ""),
        "source_repo": deploy.get("source_repo", ""), "source_branch": deploy.get("source_branch", ""),
    }


def reviewer_login(settings: dict) -> str:
    """Rev's GitHub login. The instance's own setting wins over the repo's; no caller can name it."""
    return (os.environ.get("FLEET_REVIEWER_LOGIN") or "").strip() or settings["reviewer_login"]


# --- checks -------------------------------------------------------------------------------------------------------

def checks_not_green(repo: str, branch: str, sha: str, named: list[str]) -> list[str]:
    """Names of the checks that keep `sha` from being green, empty when it is green.

    Required are the checks named by branch protection, by rulesets and by sdlc.yaml. When none is named, or the rulesets
    cannot be read, every check on the commit has to pass and there has to be at least one.
    """
    ref = segment(branch)
    protection = rec(rec(rec(read(f"/repos/{repo}/branches/{ref}")).get("protection")).get("required_status_checks"))
    rules = read(f"/repos/{repo}/rules/branches/{ref}", (403, 404))
    required: list[tuple[str, int | None]] = [(name, None) for name in named]

    def add(context, app) -> None:
        if isinstance(context, str) and context:
            required.append((context, int(app) if is_int(app) and app > 0 else None))

    for c in records(protection.get("checks")):
        add(c.get("context"), c.get("app_id"))
    for c in protection.get("contexts") if isinstance(protection.get("contexts"), list) else []:
        add(c, None)
    for rule in records(rules):
        if rule.get("type") == "required_status_checks":
            for c in records(rec(rule.get("parameters")).get("required_status_checks")):
                add(c.get("context"), c.get("integration_id"))

    found = [(text(r.get("name")), rec(r.get("app")).get("id"), r.get("status") == "completed" and r.get("conclusion") in PASSED)
             for r in read_all(f"/repos/{repo}/commits/{sha}/check-runs", "check_runs")]
    found += [(text(s.get("context")), None, s.get("state") == "success") for s in read_all(f"/repos/{repo}/commits/{sha}/status", "statuses")]

    bad: set[str] = set()
    for context, app in required:
        # A commit status does not say which app wrote it, so it cannot meet a requirement that names an app.
        hits = [ok for name, by, ok in found if name == context and (app is None or by == app)]
        if not hits or not all(hits):
            bad.add(context)
    if not required or rules is None:
        if not found:
            bad.add("(no checks reported)")
        bad |= {name for name, _, ok in found if not ok}
    return sorted(bad)
