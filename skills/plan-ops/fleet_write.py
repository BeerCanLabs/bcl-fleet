"""The writes of the fleet's tools to GitHub, through the factory's egress like the reads in fleet_github.py.

Each caller names one fixed target. The egress puts the agent's own GitHub App token on the call, so no tool holds a
credential. A write whose answer is lost is never sent again unseen: the caller looks first whether it happened.
"""
from __future__ import annotations

import http.client
import json
import os
import time
import urllib.error
import urllib.request

from fleet_github import GateReadError, NoRedirect, is_dry, read_all, rec, text  # noqa: F401 - is_dry for the callers
from fleet_markers import _OPENER, _SECRETS, escape_comments

#: GitHub takes at most 65,536 characters.
MAX_TEXT = 60_000


class WriteLost(Exception):
    """No usable answer: the write may have happened."""


def send(method: str, path: str, body: dict, org: str = "") -> tuple[int, dict]:
    """(status, answer). A call whose path names no owner (GraphQL) says in `org` whose it is. Raises WriteLost when nobody can say what came of it."""
    base, token = ((os.environ.get(k) or "").strip().rstrip("/") for k in ("GITHUB_BASE_URL", "FACTORY_RUN_TOKEN"))
    if not base or not token:
        raise GateReadError("github_not_configured", "This agent has no GitHub route: GITHUB_BASE_URL or FACTORY_RUN_TOKEN is not set.")
    req = urllib.request.Request(base + path, data=json.dumps(body).encode("utf-8"), method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "fleet-write", **({"X-GitHub-Org": org} if org else {})})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=30) as resp:
            return resp.status, rec(json.loads(resp.read().decode("utf-8") or "{}"))
    except urllib.error.HTTPError as err:
        with err:
            if err.code >= 500:
                raise WriteLost(f"GitHub answered {err.code}") from None
            return err.code, {}
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
        raise WriteLost("GitHub gave no usable answer") from None


def check_text(said: str) -> str:
    if not isinstance(said, str) or not said.strip():
        raise GateReadError("input_invalid", "the text is empty")
    if len(said) > MAX_TEXT:
        raise GateReadError("input_invalid", f"the text is longer than {MAX_TEXT} characters")
    if any(p.search(said) for p in _SECRETS):
        raise GateReadError("secret_rejected", "The text holds something shaped like a secret, so it was not posted.")
    return said


def plain_text(said: str) -> str:
    """Text an agent wrote itself. It may not carry a fleet record: those come only from the tools that decide."""
    if _OPENER.search(check_text(said)):
        raise GateReadError("input_invalid", "the text may not hold a fleet record (<!-- fleet-...); the tools that decide add their own")
    return escape_comments(said)


def comment(repo: str, number: int, said: str) -> dict:
    """Posts one comment on an issue or pull request. When the answer is lost it looks whether the comment is there."""
    check_text(said)
    for wait in (1, 3, None):
        try:
            known = {c.get("id") for c in read_all(f"/repos/{repo}/issues/{int(number)}/comments")}
            break
        except GateReadError:
            if wait is None:
                raise
            time.sleep(wait)  # what is said here was often paid for, and nothing is posted yet
    try:
        status, made = send("POST", f"/repos/{repo}/issues/{int(number)}/comments", {"body": said})
    except WriteLost as err:
        there = [c for c in read_all(f"/repos/{repo}/issues/{int(number)}/comments") if c.get("id") not in known and text(c.get("body")).strip() == said.strip()]
        if not there:
            raise GateReadError("comment_not_posted", f"{err}, and the comment is not there. Call this again.") from None
        return {"comment_url": text(there[-1].get("html_url"))}
    if status not in (200, 201):
        raise GateReadError("comment_not_posted", f"GitHub answered {status} for a comment on {repo}#{int(number)}. The agent's GitHub App must be installed there and may comment.")
    return {"comment_url": text(made.get("html_url"))}
