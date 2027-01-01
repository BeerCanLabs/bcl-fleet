"""The one count of failed attempts a story has (process/review-loop.md, "When a story stops").

Review send-backs, QA failures and juror errors share it. It is read from the records on the story's pull requests, so no
agent has to remember it and no caller can state it. `count` is the Python twin of countAttempts in
portal/src/review/loop.ts; both run the cases in tests/fixtures/attempts.json.
"""
from __future__ import annotations

import json
import re
from datetime import datetime

from fleet_github import GateReadError, may_write, read, read_all, read_pull, rec, records, same_login, text
from fleet_markers import format_marker, is_int, one_line, parse_qa_result, parse_verdict, read_marker, with_marker

#: Code default of review.max_retry_loops in process/tunables.md; the agent passes the product's resolved value.
DEFAULT_LIMIT = 5
KINDS = (("review", "review send-back"), ("qa", "QA failure"), ("juror", "juror error"))
#: GitHub's own closing forms: #1, owner/name#1 and the issue's address.
_CLOSES = re.compile(r"\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+(?:https:/{2}[^\s/]+/([\w.-]+/[\w.-]+)/issues/|([\w.-]+/[\w.-]+)?#)([1-9][0-9]*)\b", re.IGNORECASE)


def why(by: dict, limit: int) -> str:
    parts = [f"{by[k]} {name}{'' if by[k] == 1 else 's'}" for k, name in KINDS]
    return f"Stopped after {sum(by.values())} failed attempts (limit {limit}): {', '.join(parts)}. A comment from someone on the team starts it again with a fresh count."


def count(events: list[dict], limit: int) -> dict:
    """`events` in time order: {kind: review|qa|juror, id?} for a failure, {kind: comment, team} for a comment,
    {kind: stop} for the record that the story stopped, whatever its limit was then.

    The same id counts once. A stopped story starts again only with a comment from the team or what they write to Flo; before it stops, no
    comment changes the count. When the product has raised its limit since a recorded stop, the story goes on with its count, and the
    team's next comment still restarts it until another attempt has failed.
    """
    by = {k: 0 for k, _ in KINDS}
    seen: set[str] = set()
    recorded = False
    for e in events:
        if e["kind"] == "stop":
            recorded = sum(by.values()) > 0  # One posted after the restart it came before says nothing new.
        elif e["kind"] == "comment":
            if e.get("team") and (recorded or sum(by.values()) >= limit):
                by, seen, recorded = {k: 0 for k in by}, set(), False
        elif e.get("id") is None or e["id"] not in seen:
            if e.get("id") is not None:
                seen.add(e["id"])
            by[e["kind"]] += 1
            recorded = False
    failed = sum(by.values())
    return {"failed_attempts": failed, "limit": limit, "by": by, "stopped": failed >= limit, **({"why": why(by, limit)} if failed >= limit else {})}


def _self_check(body: str) -> dict | None:
    """The record of Cody's last self-check in a pull request's text; people may write below it."""
    said = re.split(r"<!--\s*fleet-self-check\s*(?=\{)", body)
    if len(said) == 1:
        return None
    whole = re.match(r"(\{.*?\})\s*-->", said[-1])
    try:
        return rec(json.loads(whole.group(1))) if whole else {}  # A damaged one is no pass; the next check replaces it.
    except (ValueError, RecursionError):
        return {}


def self_check_passed(body: str, head: str) -> bool:
    record = _self_check(body) or {}
    return record.get("passed") is True and head != "" and record.get("head_sha") == head


def not_checked(pull: dict) -> str | None:
    """Why nobody looks at this pull request yet (process/self-check.md), or None. One without a self-check, such as a
    person's own, is not held for that; a commit pushed after the check is, until the check has passed for it too."""
    if pull["draft"]:
        return "pull_request_is_draft"
    return None if _self_check(pull["body"]) is None or self_check_passed(pull["body"], pull["head"]) else "self_check_not_current"


def _said(body: str) -> str:
    """The text without what GitHub does not read as said: closed comments, code blocks and code in a line."""
    out, fence = [], ""
    for line in re.sub(r"<!--.*?-->", " ", body, flags=re.DOTALL).splitlines():
        tick = re.match(r"[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}(?=[^`]*$)|~{3,})(.*)$", line)
        if fence:
            if tick and tick.group(1)[0] == fence[0] and len(tick.group(1)) >= len(fence) and not tick.group(2).strip():
                fence = ""
        elif tick:
            fence = tick.group(1)
        else:
            out.append(re.sub(r"(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)", " ", line))
    return "\n".join(out)


def stories_of(body: str, repo: str) -> list[int]:
    """The stories of this repo a pull request closes. One named with `Closes`, as process/workflow.md step 8 says, comes first."""
    found = [(not m.group(1).lower().startswith("close"), int(m.group(4))) for m in _CLOSES.finditer(_said(body)) if same_login(m.group(2) or m.group(3) or repo, repo)]
    return list(dict.fromkeys(n for _, n in sorted(found, key=lambda f: f[0])))


def _pulls_of(repo: str, story: int, trusted) -> dict[int, bool]:
    """{number: closes the story} of the story's pull requests, so a new pull request does not start a new count.

    Those by an app or a person who may write to the repo that close the story, or that close none and name it, or named
    it once: taking the line out later does not take the failures away. A stranger's pull request never joins, and a
    mention in someone else's comment does not make one join.
    """
    out = {}
    for e in read_all(f"/repos/{repo}/issues/{story}/timeline"):
        issue = rec(rec(e.get("source")).get("issue"))
        if e.get("event") != "cross-referenced" or not isinstance(issue.get("pull_request"), dict) or not is_int(issue.get("number")):
            continue
        if not same_login(text(rec(issue.get("repository")).get("full_name")), repo) or not trusted(rec(issue.get("user"))):
            continue
        body, stories = text(issue.get("body")), stories_of(text(issue.get("body")), repo)
        by_author = same_login(text(rec(e.get("actor")).get("login")), text(rec(issue.get("user")).get("login")))
        if story in stories or (not stories and (by_author or re.search(rf"(?:(?<![\w.-])#|/{re.escape(repo)}/issues/){story}\b", _said(body), re.IGNORECASE))):
            out[int(issue["number"])] = story in stories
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


def fails(body: str) -> bool:
    """Whether a fleet record tells of a failed attempt or of the stop."""
    record = parse_verdict(body) or parse_qa_result(body)
    return read_marker(body, "fleet-story-stopped") is not None or bool(record and failure_of(body, record["pr"]))


def _was_last(body: str) -> bool:
    """Whether the record of a failure says that it stopped the story."""
    return rec(parse_verdict(body)).get("outcome") == "close_rethink" or rec(parse_qa_result(body)).get("stopped") is True


def qa_id(pr: int, head_sha: str) -> str:
    """One head fails QA once, however often its result is posted or gated."""
    return f"qa:{int(pr)}:{head_sha}"


def is_go(body: str) -> bool:
    mark = read_marker(body, "fleet-next-step")
    return mark is not None and mark.get("step") == "story_goes_on"


def is_record(body: str) -> bool:
    """Whether only a fleet agent writes this: who posts it on a plain account is an agent."""
    return any(read_marker(body, name) is not None for name in ("fleet-verdict", "fleet-qa-result", "fleet-story-stopped")) or (read_marker(body, "fleet-next-step") is not None and not is_go(body))


def go_of(post: dict, agents: set[str], coders: set[str]) -> str:
    """When a person told Flo to go or wrote to her, as Flo's `story_goes_on` record says it, or "". It is one only from an app or an agent account (`agents`): what
    a person writes restarts as their comment does. Never from a workflow of the product or from who writes its code (`coders`), which could write
    one for themselves. The time is a real one and not later than the comment. Logins are in lower case."""
    body, user = text(post.get("body")), rec(post.get("user"))
    who = text(user.get("login")).lower()
    if not is_go(body) or who == "github-actions[bot]" or who in coders or not (user.get("type") == "Bot" or who in agents):
        return ""
    go = text(read_marker(body, "fleet-next-step").get("go"))
    try:
        datetime.strptime(go, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return ""
    return go if len(go) == 20 and go <= text(post.get("created_at")) else ""


def authors(repo: str, pulls: list[int]) -> set[str]:
    """Who opened these pull requests, in lower case."""
    return {text(rec(rec(read(f"/repos/{repo}/pulls/{int(n)}")).get("user")).get("login")).lower() for n in pulls} - {""}


def coders(repo: str) -> set[str]:
    """Who opens pull requests that close an issue, in lower case: where no one story is at hand, that is who writes the code."""
    return {text(rec(p.get("user")).get("login")).lower() for p in records(read(f"/repos/{repo}/pulls?state=all&per_page=100")) if stories_of(text(p.get("body")), repo)} - {""}


def check_limit(limit) -> int:
    limit = DEFAULT_LIMIT if limit is None else limit
    if not is_int(limit) or not 1 <= limit <= 10:
        raise GateReadError("input_invalid", "max_retry_loops must be a whole number from 1 to 10")
    return int(limit)


def read_attempts(repo, pr, limit=None, pending: dict | None = None, story: int | None = None) -> dict:
    """The story's count, from GitHub. `pending` is a failure that is not posted yet; it is counted as the latest.

    A record counts when an app installed on the repo, but not a workflow, or a person who may write to it posted it. Flo's record
    of a person's go restarts a stopped story as a comment of the team does, when the go was after the last failure (`stopped_at`).
    A comment is the team's when a person who may write to the repo wrote it themselves. A review's text is not taken as such a
    comment, because GitHub does not say whether an app wrote it. `story` is the story the caller knows of; the pull request must
    not name another.
    """
    limit = check_limit(limit)
    allowed: dict[str, bool] = {}

    def trusted(user: dict) -> bool:
        who = text(user.get("login"))
        if user.get("type") == "Bot":
            return who.lower() != "github-actions[bot]"  # a workflow of the product; no agent writes as it
        if who and who not in allowed:
            allowed[who] = may_write(repo, who)
        return allowed.get(who, False)

    pull = read_pull(repo, pr)
    named = stories_of(pull["body"], repo)
    if story is not None and named and story not in named:
        raise GateReadError("story_mismatch", f"The pull request closes story #{named[0]}, not #{int(story)}.")
    # A stranger's pull request does not join a story by naming it; a caller that knows the story may still ask for it.
    joins = named if trusted(pull["user"]) else []
    story = int(story) if story is not None else joins[0] if joins else None
    # A failure counts wherever the story was named; a comment restarts it only where people speak about the story.
    closes = {**(_pulls_of(repo, story, trusted) if story else {}), pull["number"]: True}
    pulls = sorted(closes)
    posts: list[tuple[str, int, dict]] = []
    for number in pulls:
        posts += [(text(r.get("submitted_at")), number, r) for r in read_all(f"/repos/{repo}/pulls/{number}/reviews")]
        posts += [(text(c.get("created_at")), number, c) for c in read_all(f"/repos/{repo}/issues/{number}/comments")]
    if story:
        posts += [(text(c.get("created_at")), 0, c) for c in read_all(f"/repos/{repo}/issues/{story}/comments")]

    events: list[dict] = []
    agents: set[str] = set()
    comments: list[tuple[int, dict]] = []
    gos: list[tuple[int, str, dict]] = []  # where in the events, the last failure before it, the post
    failed_at = ""
    failed_on: set[int] = set()
    for at, number, post in sorted(posts, key=lambda p: p[0]):
        user, body = rec(post.get("user")), text(post.get("body"))
        failure = failure_of(body, number) if number else None
        stop = read_marker(body, "fleet-story-stopped") is not None or (failure is not None and _was_last(body))
        if closes.get(number, True) and "submitted_at" not in post and is_go(body):
            gos.append((len(events), failed_at, post))
        elif read_marker(body, "fleet-next-step") is not None and trusted(user):
            agents.add(text(user.get("login")).lower())
        elif failure or stop:
            if trusted(user):
                failed_at = at
                if failure:
                    failed_on.add(number)
                agents.add(text(user.get("login")).lower())
                events += ([failure] if failure else []) + ([{"kind": "stop"}] if stop else [])
        elif closes.get(number, True) and body.strip() and "submitted_at" not in post and user.get("type") == "User" and not post.get("performed_via_github_app") and "<!-- fleet-" not in body:
            comments.append((len(events), user))
    # An agent that uses a plain account is known by the records it posts, and its comments never restart a story.
    restarts = [where for where, user in comments if text(user.get("login")).lower() not in agents and trusted(user)]
    # A pull request that failed for the story holds its code, also when its closing line was taken out since.
    closing = [n for n in pulls if closes[n] or n in failed_on]
    wrote = authors(repo, closing) if gos else set()
    restarts += [where for where, last, post in gos if go_of(post, agents, wrote) > last and trusted(rec(post.get("user")))]
    for where in sorted(restarts, reverse=True):
        events.insert(where, {"kind": "comment", "team": True})
    if pending:
        events.append(pending)
    alone = {} if story else {"warning": "No story counts with this pull request: it closes none, or its author may not write to the repo. Only its own failures are counted."}
    waits = not_checked(pull)
    counted = count(events, limit)
    return {"story": story, "pr": pull["number"], "pulls": pulls, "closing": closing, **counted, **({"stopped_at": failed_at} if counted["stopped"] else {}), **alone, **({"not_checked": waits} if waits else {})}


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


def qa_comment(result: dict, stopped: bool = False) -> str:
    """The comment that records a failed qa-result, for the count."""
    failing = [c for c in result["criteria"] if c["result"] == "fail"]
    lines = [f"QA failed on `{result['head_sha']}`.", "", *(f"- {one_line(c['id'])}: {one_line(c['criterion'])}" for c in failing)]
    record = {"v": 1, "pr": int(result["pr"]), "story": int(result["story"]), "head_sha": result["head_sha"], "overall": "fail", "failing": len(failing), **({"stopped": True} if stopped else {})}
    return with_marker("\n".join(lines), format_marker("fleet-qa-result", record))
