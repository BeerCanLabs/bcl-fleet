"""The one count of failed attempts a story has (process/review-loop.md, "When a story stops").

Review send-backs, QA failures and juror errors share it. It is read from the records on the story's pull requests, so no
agent has to remember it and no caller can state it. `count` is the Python twin of countAttempts in
portal/src/review/loop.ts; both run the cases in tests/fixtures/attempts.json.
"""
from __future__ import annotations

import re

from fleet_github import GateReadError, may_write, read_all, read_pull, rec, same_login, text
from fleet_markers import format_marker, is_int, one_line, parse_qa_result, parse_verdict, read_marker, with_marker

#: Code default of review.max_retry_loops in process/tunables.md; the agent passes the product's resolved value.
DEFAULT_LIMIT = 5
KINDS = (("review", "review send-back"), ("qa", "QA failure"), ("juror", "juror error"))
#: GitHub's own closing forms: #1, owner/name#1 and the issue's address.
_CLOSES = re.compile(r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+(?:https://[^\s/]+/([\w.-]+/[\w.-]+)/issues/|([\w.-]+/[\w.-]+)?#)([1-9][0-9]*)\b", re.IGNORECASE)


def why(by: dict, limit: int) -> str:
    parts = [f"{by[k]} {name}{'' if by[k] == 1 else 's'}" for k, name in KINDS]
    return f"Stopped after {sum(by.values())} failed attempts (limit {limit}): {', '.join(parts)}. A comment from someone on the team starts it again with a fresh count."


def count(events: list[dict], limit: int) -> dict:
    """`events` in time order: {kind: review|qa|juror, id?} for a failure, {kind: comment, team} for a comment,
    {kind: stop} for the record that the story stopped.

    The same id counts once. A stopped story starts again only with a comment from the team; before it stops, no
    comment changes the count. A recorded stop holds also when the product has raised its limit since.
    """
    by = {k: 0 for k, _ in KINDS}
    seen: set[str] = set()
    recorded = False
    for e in events:
        if e["kind"] == "stop":
            recorded = True
        elif e["kind"] == "comment":
            if e.get("team") and (recorded or sum(by.values()) >= limit):
                by, seen, recorded = {k: 0 for k in by}, set(), False
        elif e.get("id") is None or e["id"] not in seen:
            if e.get("id") is not None:
                seen.add(e["id"])
            by[e["kind"]] += 1
    failed = sum(by.values())
    return {"failed_attempts": failed, "limit": limit, "by": by, "stopped": failed >= limit, **({"why": why(by, limit)} if failed >= limit else {})}


def story_of(body: str, repo: str) -> int | None:
    """The story of this repo a pull request closes, from its `Closes #<story>` line."""
    for found in _CLOSES.finditer(body):
        if same_login(found.group(1) or found.group(2) or repo, repo):
            return int(found.group(3))
    return None


def _pulls_of(repo: str, story: int, trusted) -> list[int]:
    """The story's pull requests, so a new pull request does not start a new count.

    Those by an app or a person who may write to the repo that name the story and close no other one: taking the closing
    line out later does not take the failures away. A stranger's pull request never joins the story.
    """
    out = []
    for e in read_all(f"/repos/{repo}/issues/{story}/timeline"):
        issue = rec(rec(e.get("source")).get("issue"))
        if e.get("event") != "cross-referenced" or not isinstance(issue.get("pull_request"), dict) or not is_int(issue.get("number")):
            continue
        if same_login(text(rec(issue.get("repository")).get("full_name")), repo) and story_of(text(issue.get("body")), repo) in (story, None) and trusted(rec(issue.get("user"))):
            out.append(int(issue["number"]))
    return out


def failure_of(body: str, pr: int) -> dict | None:
    """The failed attempt a fleet record tells of, or None."""
    verdict = parse_verdict(body)
    if verdict and verdict["pr"] == pr:
        if verdict["outcome"] in ("send_back", "close_rethink"):
            return {"kind": "review", "id": f"review:{int(pr)}:{verdict['head_sha']}:{verdict.get('round')}"}
        # A round that started no juror (needs-split, checks not green) is not an attempt. Each one that did counts, also
        # when it failed in the same way as the last: a repeated round can write the same report again.
        if verdict["outcome"] == "review_error" and verdict.get("jurors"):
            return {"kind": "juror"}
        return None
    result = parse_qa_result(body)
    if result and result["pr"] == pr and result["overall"] == "fail":
        return {"kind": "qa", "id": qa_id(pr, result["head_sha"])}
    return None


def qa_id(pr: int, head_sha: str) -> str:
    """One head fails QA once, however often its result is posted or gated."""
    return f"qa:{int(pr)}:{head_sha}"


def check_limit(limit) -> int:
    limit = DEFAULT_LIMIT if limit is None else limit
    if not is_int(limit) or not 1 <= limit <= 10:
        raise GateReadError("input_invalid", "max_retry_loops must be a whole number from 1 to 10")
    return int(limit)


def read_attempts(repo, pr, limit=None, pending: dict | None = None, story: int | None = None) -> dict:
    """The story's count, from GitHub. `pending` is a failure that is not posted yet; it is counted as the latest.

    A record counts when an app installed on the repo or a person who may write to it posted it. A comment is the team's
    when a person who may write to the repo wrote it themselves. A review's text is not taken as such a comment, because
    GitHub does not say whether an app wrote it. `story` is the story the caller knows of; the pull request must not name another.
    """
    limit = check_limit(limit)
    allowed: dict[str, bool] = {}

    def trusted(user: dict) -> bool:
        who = text(user.get("login"))
        if user.get("type") == "Bot":
            return True
        if who and who not in allowed:
            allowed[who] = may_write(repo, who)
        return allowed.get(who, False)

    pull = read_pull(repo, pr)
    named = story_of(pull["body"], repo) if trusted(pull["user"]) else None
    if story is not None and named not in (None, story):
        raise GateReadError("story_mismatch", f"The pull request closes story #{named}, not #{int(story)}.")
    story = named if story is None else int(story)
    pulls = sorted({pull["number"], *(_pulls_of(repo, story, trusted) if story else [])})
    posts: list[tuple[str, int, dict]] = []
    for number in pulls:
        posts += [(text(r.get("submitted_at")), number, r) for r in read_all(f"/repos/{repo}/pulls/{number}/reviews")]
        posts += [(text(c.get("created_at")), number, c) for c in read_all(f"/repos/{repo}/issues/{number}/comments")]
    if story:
        posts += [(text(c.get("created_at")), 0, c) for c in read_all(f"/repos/{repo}/issues/{story}/comments")]

    events: list[dict] = []
    agents: set[str] = set()
    comments: list[tuple[int, dict]] = []
    for at, number, post in sorted(posts, key=lambda p: p[0]):
        user, body = rec(post.get("user")), text(post.get("body"))
        failure = failure_of(body, number) if number else None
        stop = read_marker(body, "fleet-story-stopped") is not None
        if failure or stop:
            if trusted(user):
                agents.add(text(user.get("login")).lower())
                events.append(failure or {"kind": "stop"})
        elif body.strip() and "submitted_at" not in post and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in body:
            comments.append((len(events), user))
    # An agent that uses a plain account is known by the records it posts, and its comments never restart a story.
    for where, user in reversed(comments):
        if text(user.get("login")).lower() not in agents and trusted(user):
            events.insert(where, {"kind": "comment", "team": True})
    if pending:
        events.append(pending)
    alone = {} if story else {"warning": "The pull request names no story it closes, so only its own failures are counted."}
    return {"story": story, "pr": pull["number"], "pulls": pulls, **count(events, limit), **alone}


def stop_comment(attempts: dict) -> dict:
    """The comment to post when the story has stopped, so a person can see why."""
    if not attempts["stopped"]:
        return {}
    record = {"v": 1, "pr": attempts["pr"], "failed_attempts": attempts["failed_attempts"], "limit": attempts["limit"]}
    return {"comment": with_marker(stop_text(attempts), format_marker("fleet-story-stopped", record))}


def stop_text(attempts: dict) -> str:
    return f"**This story has stopped.** {attempts['why']}"


def run(repo, pr, limit=None) -> dict:
    attempts = read_attempts(repo, pr, limit)
    return {**attempts, **stop_comment(attempts)}


def qa_comment(result: dict) -> str:
    """The comment that records a failed qa-result, for the count."""
    failing = [c for c in result["criteria"] if c["result"] == "fail"]
    lines = [f"QA failed on `{result['head_sha']}`.", "", *(f"- {one_line(c['id'])}: {one_line(c['criterion'])}" for c in failing)]
    record = {"v": 1, "pr": int(result["pr"]), "story": int(result["story"]), "head_sha": result["head_sha"], "overall": "fail", "failing": len(failing)}
    return with_marker("\n".join(lines), format_marker("fleet-qa-result", record))
