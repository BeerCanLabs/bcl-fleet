"""Factory entry for the fleet's flow-ops skill: the writes of Flo on a pull request or story.

Only Flo adopts it. Each tool decides from what GitHub says at that moment, with the same code as the gates of board-ops,
and then makes one fixed write: it merges only what the merge gate allows, and posts only records it made itself.
"""
from __future__ import annotations

from pathlib import Path

import fleet_attempts
import merge_rules
import qa_gate
from fleet_github import REPO, GateReadError, answer, is_dry, may_write, read, read_all, read_pull, rec, text
from fleet_markers import is_int, read_marker
from fleet_write import WriteLost, comment, plain_text, send

HERE = Path(__file__).resolve().parent
SKILL_ID = "flow-ops"
DOC_FILES = ("fleet-skill.yaml", "SKILL.md", "README.md")
BLOCKED = "blocked"


def instructions(arguments: dict, context: dict) -> str:
    parts = []
    for name in DOC_FILES:
        path = HERE / name
        if path.is_file():
            parts.append(f"# {name}\n\n" + path.read_text(encoding="utf-8"))
    return f"Instructions for the fleet skill {SKILL_ID}.\n\n" + "\n\n".join(parts)


def _merge(repo, pr, limit=None) -> dict:
    pull = read_pull(repo, pr)
    path = f"/repos/{repo}/pulls/{pull['number']}"
    merged = lambda: rec(read(path)).get("merged") is True
    if pull["state"] != "open" and merged():
        return {"merged": True, "already": True, "head_sha": pull["head"]}
    gate = merge_rules.run(repo, pr, limit)
    if not gate["merge"]:
        return {"merged": False, **{k: v for k, v in gate.items() if k != "merge"}}
    if pull["base"] != pull["default_branch"]:
        return {"merged": False, "reason": "not_the_default_branch", "head_sha": gate["head_sha"], "base": pull["base"]}
    allowed = rec(read(f"/repos/{repo}"))
    # A rebase makes new commits, which nobody reviewed.
    methods = [m for m, key in (("merge", "allow_merge_commit"), ("squash", "allow_squash_merge")) if allowed.get(key) is not False]
    status = None
    for method in methods:
        try:
            # GitHub refuses when the head is another one by now.
            status, made = send("PUT", f"/repos/{repo}/pulls/{pull['number']}/merge", {"sha": gate["head_sha"], "merge_method": method})
        except WriteLost as err:
            if merged():
                return {"merged": True, "head_sha": gate["head_sha"], "method": method}
            raise GateReadError("merge_not_done", f"{err}, and the pull request is not merged. Call this again.") from None
        if status == 200 and made.get("merged") is True:
            return {"merged": True, "head_sha": gate["head_sha"], "merge_sha": text(made.get("sha")), "method": method}
        if status != 405:  # 405: a rule of the branch does not take this method, for example a linear history
            break
    return {"merged": False, "head_sha": gate["head_sha"], **({"reason": "github_refused", "status": status} if methods else {"reason": "merge_method_not_allowed"})}


def _trusted(repo: str, post: dict) -> bool:
    user = rec(post.get("user"))
    return user.get("type") == "Bot" or (text(user.get("login")) != "" and may_write(repo, text(user.get("login"))))


def _posts(repo: str, attempts: dict) -> list[dict]:
    """The comments on the story and all its pull requests, oldest first."""
    numbers = [*attempts["pulls"], *([attempts["story"]] if attempts["story"] else [])]
    return sorted((c for n in dict.fromkeys(numbers) for c in read_all(f"/repos/{repo}/issues/{n}/comments")), key=lambda c: text(c.get("created_at")))


def _since_restart(repo: str, posts: list[dict]) -> list[dict]:
    """Those after the last one a person of the team wrote: that restarts a stopped story."""
    for i in reversed(range(len(posts))):
        if rec(posts[i].get("user")).get("type") == "User" and not posts[i].get("performed_via_github_app") and "<!-- fleet-" not in text(posts[i].get("body")) and _trusted(repo, posts[i]):
            return posts[i + 1:]
    return posts


def _record_qa(result, limit=None) -> dict:
    """Gates one qa-result and posts the record of a failure, once for each head. A restart begins a new count, so it is posted again after one."""
    decision = qa_gate.run(result, limit)
    said = decision.pop("comment", None)
    if said is None:
        return {**decision, "posted": False}
    pr = int(result["pr"])
    failure = fleet_attempts.failure_of(said, pr)
    for post in _since_restart(result["repo"], _posts(result["repo"], fleet_attempts.read_attempts(result["repo"], pr, limit, story=int(result["story"])))):
        if fleet_attempts.failure_of(text(post.get("body")), pr) == failure and _trusted(result["repo"], post):
            return {**decision, "posted": False, "already": True}
    return {**decision, "posted": True, **comment(result["repo"], pr, said)}


def _label(repo: str, number: int, on: bool) -> bool:
    """Puts `blocked` on the story or takes it off. True when it changed. One a person put there is theirs to take off."""
    has = any(rec(i).get("name") == BLOCKED for i in rec(read(f"/repos/{repo}/issues/{number}")).get("labels") or [])
    if has == on:
        return False
    if not on:
        given = [e for e in read_all(f"/repos/{repo}/issues/{number}/timeline") if e.get("event") == "labeled" and rec(e.get("label")).get("name") == BLOCKED]
        if not given or rec(given[-1].get("actor")).get("type") != "Bot":
            return False
    try:
        status, _ = send("POST", f"/repos/{repo}/issues/{number}/labels", {"labels": [BLOCKED]}) if on else send("DELETE", f"/repos/{repo}/issues/{number}/labels/blocked", {})
    except WriteLost as err:
        raise GateReadError("label_not_changed", f"{err}. Call this again.") from None
    # 404 for taking it off: it is off already.
    if status not in ((200,) if on else (200, 204, 404)):
        raise GateReadError("label_not_changed", f"GitHub answered {status} for the label {BLOCKED} on {repo}#{number}.")
    return True


def _sync_stop(repo, pr, limit=None) -> dict:
    """Makes the pull request and the story say what the count of failed attempts says now."""
    attempts = fleet_attempts.run(repo, pr, limit)
    said = attempts.pop("comment", None)
    out: dict = {**attempts, "posted": False}
    posts = _posts(repo, attempts)
    stop = lambda some: any(read_marker(text(p.get("body")), "fleet-story-stopped") is not None and _trusted(repo, p) for p in some)
    if said:
        if not stop(_since_restart(repo, posts)):
            out.update(posted=True, **comment(repo, attempts["pr"], said))
    if attempts["story"] and (said or stop(posts)):  # without a stop the label has another reason
        out["label_changed"] = _label(repo, attempts["story"], bool(said))
    return out


def _comment(repo, number, said) -> dict:
    if not isinstance(repo, str) or not REPO.fullmatch(repo) or not is_int(number) or number < 1:
        raise GateReadError("input_invalid", "repo must be owner/name and number an issue or pull request")
    return comment(repo, int(number), plain_text(said))


def _tool(fn, *keys):
    def handler(arguments: dict, context: dict) -> str:
        return answer(fn, *(arguments.get(k) for k in keys), dry=is_dry(arguments, context), plan={k: arguments.get(k) for k in keys if k in ("repo", "pr", "number")})
    return handler


def tools() -> list[dict]:
    repo, pr = {"type": "string", "description": "owner/name"}, {"type": "integer", "minimum": 1}
    limit = {"type": "integer", "minimum": 1, "maximum": 10, "description": "The product's review.max_retry_loops: how many failed attempts stop a story (default 5)."}
    dry = {"dryRun": {"type": "boolean"}}
    return [
        {
            "name": "flow_ops_instructions",
            "description": "Returns the instructions of the fleet's flow-ops skill: its needs, tools, rules and errors. Call this before using the skill.",
            "parameters": {"type": "object", "properties": {}},
            "handler": instructions,
        },
        {
            "name": "flow_ops_merge",
            "description": "Merges a pull request into the default branch when the merge gate allows it, at exactly the commit the gate checked. It asks the gate itself (the same as board_ops_merge_gate), so call only this. merged false comes with the gate's reason; nothing was merged then.",
            "parameters": {"type": "object", "properties": {"repo": repo, "pr": pr, "max_retry_loops": limit, **dry}, "required": ["repo", "pr"]},
            "handler": _tool(_merge, "repo", "pr", "max_retry_loops"),
        },
        {
            "name": "flow_ops_record_qa",
            "description": "Gates one qa-result (the same as board_ops_qa_gate) and posts the record of a failure on the pull request, once for each commit, so it counts as a failed attempt. Returns the action to take next.",
            "parameters": {"type": "object", "properties": {"result": {"type": "object", "description": "The qa-result, exactly as Tessa returned it."}, "max_retry_loops": limit, **dry}, "required": ["result"]},
            "handler": _tool(_record_qa, "result", "max_retry_loops"),
        },
        {
            "name": "flow_ops_sync_stop",
            "description": "Counts the story's failed attempts (the same as board_ops_attempts) and makes GitHub say it: when the story has stopped it posts why, once, and puts the label blocked on the story; when someone on the team has restarted it, it takes the label off. Start no agent on the story while stopped is true.",
            "parameters": {"type": "object", "properties": {"repo": repo, "pr": pr, "max_retry_loops": limit, **dry}, "required": ["repo", "pr"]},
            "handler": _tool(_sync_stop, "repo", "pr", "max_retry_loops"),
        },
        {
            "name": "flow_ops_comment",
            "description": "Posts a comment in your own words on an issue or pull request: a handoff note, a decision brief, a budget message. It refuses fleet records and anything shaped like a secret.",
            "parameters": {"type": "object", "properties": {"repo": repo, "number": {"type": "integer", "minimum": 1, "description": "The issue or pull request."}, "text": {"type": "string"}, **dry}, "required": ["repo", "number", "text"]},
            "handler": _tool(_comment, "repo", "number", "text"),
        },
    ]
