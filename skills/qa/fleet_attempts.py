"""The one count of failed attempts a story has (process/review-loop.md, "When a story stops").

Review send-backs, QA failures and juror errors share it. It is read from the records on the story's pull requests, so no
agent has to remember it and no caller can state it. `count` is the Python twin of countAttempts in
portal/src/review/loop.ts; both run the cases in tests/fixtures/attempts.json.
"""
from __future__ import annotations

import re

from fleet_github import GateReadError, may_write, read_all, read_pull, rec, same_login, text
from fleet_markers import format_marker, is_int, one_line, parse_qa_result, parse_verdict, with_marker

#: Code default of review.max_retry_loops in process/tunables.md; the agent passes the product's resolved value.
DEFAULT_LIMIT = 5
KINDS = (("review", "review send-back"), ("qa", "QA failure"), ("juror", "juror error"))
_CLOSES = re.compile(r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+#([1-9][0-9]*)\b", re.IGNORECASE)


def why(by: dict, limit: int) -> str:
    parts = [f"{by[k]} {name}{'' if by[k] == 1 else 's'}" for k, name in KINDS]
    return f"Stopped after {sum(by.values())} failed attempts (limit {limit}): {', '.join(parts)}. A comment from someone on the team starts it again with a fresh count."


def count(events: list[dict], limit: int) -> dict:
    """`events` in time order: {kind: review|qa|juror, id?} for a failure, {kind: comment, team} for a comment.

    The same id counts once. A stopped story starts again only with a comment from the team; before it stops, no
    comment changes the count.
    """
    by = {k: 0 for k, _ in KINDS}
    seen: set[str] = set()
    for e in events:
        stopped = sum(by.values()) >= limit
        if e["kind"] == "comment":
            if stopped and e.get("team"):
                by, seen = {k: 0 for k in by}, set()
        elif e.get("id") is None or e["id"] not in seen:
            if e.get("id") is not None:
                seen.add(e["id"])
            by[e["kind"]] += 1
    failed = sum(by.values())
    return {"failed_attempts": failed, "limit": limit, "by": by, "stopped": failed >= limit, **({"why": why(by, limit)} if failed >= limit else {})}


def story_of(body: str) -> int | None:
    """The story a pull request closes, from its `Closes #<story>` line."""
    found = _CLOSES.search(body)
    return int(found.group(1)) if found else None


def _pulls_of(repo: str, story: int) -> list[int]:
    """Every pull request of the repo that closes the story, so a new pull request does not start a new count."""
    out = []
    for e in read_all(f"/repos/{repo}/issues/{story}/timeline"):
        issue = rec(rec(e.get("source")).get("issue"))
        if e.get("event") != "cross-referenced" or not isinstance(issue.get("pull_request"), dict) or not is_int(issue.get("number")):
            continue
        if same_login(text(rec(issue.get("repository")).get("full_name")), repo) and story_of(text(issue.get("body"))) == story:
            out.append(int(issue["number"]))
    return out


def failure_of(body: str, pr: int) -> dict | None:
    """The failed attempt a fleet record tells of, or None."""
    verdict = parse_verdict(body)
    if verdict and verdict["pr"] == pr:
        if verdict["outcome"] in ("send_back", "close_rethink"):
            return {"kind": "review"}
        # A round that started no juror (needs-split, checks not green) is not an attempt.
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


def read_attempts(repo, pr, limit=None, pending: dict | None = None) -> dict:
    """The story's count, from GitHub. `pending` is a failure that is not posted yet; it is counted as the latest.

    A record counts when an app installed on the repo or a person who may write to it posted it. A comment is the team's
    when a person who may write to the repo wrote it themselves.
    """
    limit = check_limit(limit)
    pull = read_pull(repo, pr)
    story = story_of(pull["body"])
    pulls = sorted({pull["number"], *(_pulls_of(repo, story) if story else [])})
    posts: list[tuple[str, int, dict]] = []
    for number in pulls:
        posts += [(text(r.get("submitted_at")), number, r) for r in read_all(f"/repos/{repo}/pulls/{number}/reviews")]
        posts += [(text(c.get("created_at")), number, c) for c in read_all(f"/repos/{repo}/issues/{number}/comments")]
    if story:
        posts += [(text(c.get("created_at")), 0, c) for c in read_all(f"/repos/{repo}/issues/{story}/comments")]

    allowed: dict[str, bool] = {}

    def trusted(user: dict) -> bool:
        who = text(user.get("login"))
        if user.get("type") == "Bot":
            return True
        if who and who not in allowed:
            allowed[who] = may_write(repo, who)
        return allowed.get(who, False)

    events: list[dict] = []
    agents = {pull["author"].lower()}
    comments: list[tuple[int, dict]] = []
    for at, number, post in sorted(posts, key=lambda p: p[0]):
        user, body = rec(post.get("user")), text(post.get("body"))
        failure = failure_of(body, number) if number else None
        if failure:
            if trusted(user):
                agents.add(text(user.get("login")).lower())
                events.append(failure)
        elif body.strip() and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in body:
            comments.append((len(events), user))
    # An agent that uses a plain account is known by the records it posts, and its comments never restart a story.
    for where, user in reversed(comments):
        if text(user.get("login")).lower() not in agents and trusted(user):
            events.insert(where, {"kind": "comment", "team": True})
    if pending:
        events.append(pending)
    return {"story": story, "pr": pull["number"], "pulls": pulls, **count(events, limit)}


def stop_comment(attempts: dict) -> dict:
    """The comment to post when the story has stopped, so a person can see why."""
    return {"comment": f"**This story has stopped.** {attempts['why']}"} if attempts["stopped"] else {}


def run(repo, pr, limit=None) -> dict:
    attempts = read_attempts(repo, pr, limit)
    return {**attempts, **stop_comment(attempts)}


def qa_comment(result: dict) -> str:
    """The comment that records a failed qa-result, for the count."""
    failing = [c for c in result["criteria"] if c["result"] == "fail"]
    lines = [f"QA failed on `{result['head_sha']}`.", "", *(f"- {one_line(c['id'])}: {one_line(c['criterion'])}" for c in failing)]
    record = {"v": 1, "pr": int(result["pr"]), "story": int(result["story"]), "head_sha": result["head_sha"], "overall": "fail", "failing": len(failing)}
    return with_marker("\n".join(lines), format_marker("fleet-qa-result", record))
