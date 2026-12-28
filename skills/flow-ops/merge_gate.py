"""The merge gate of process/quality-dial.md, decided from what GitHub says and not from what the caller says.

Python twin of runMergeGate in portal/src/review/merge-gate.ts. Both run the cases in tests/fixtures/merge_gate.json.
"""
from __future__ import annotations

import re

import pin_check
from fleet_github import assert_same_head, checks_not_green, may_write, read_all, read_pull, read_settings, rec, reviewer_login, same_login, text
from fleet_markers import is_int, parse_pin_check, parse_verdict

_VERDICT_LIKE = re.compile(r"<!--[ \t\n\r\f\v]*fleet-verdict", re.IGNORECASE)

#: A person accepts the late blockers of a pull request: the first line of a comment (process/severity-rubric.md).
_LATE_ACCEPT = re.compile(r"[ \t]*late blockers?:[ \t]*accept(?![A-Za-z0-9_-])", re.IGNORECASE | re.ASCII)


def _late_blockers(pull: dict, reviewer: str, posted: list[tuple[str, str]], comments: list[dict], before: str | None = None) -> tuple[list[str], list[str]]:
    """The late blockers Rev's records name for the current head, and those of them a person accepted.

    One found on an earlier head needs nothing more: this head was reviewed since. An acceptance is a person's comment
    written after the record that first named the blocker and, when `before` is given, before that time. The person may
    write to the repo, and is neither the author nor the reviewer.
    """
    first: dict[str, str] = {}
    named: set[str] = set()
    for at, said in sorted(posted, key=lambda p: p[0]):
        record = parse_verdict(said)
        if record is None or record["pr"] != pull["number"] or not isinstance(record.get("late_blocker_ids"), list):
            continue
        for fid in map(str, record["late_blocker_ids"]):
            first.setdefault(fid, at)
            if record["head_sha"] == pull["head"]:
                named.add(fid)
        # On the last attempt the jury voted on it for this head and did not keep it.
        dropped = record.get("dropped_late_blocker_ids")
        if record["head_sha"] == pull["head"] and isinstance(dropped, list):
            named.difference_update(map(str, dropped))
    if not named:
        return [], []
    allowed: dict[str, bool] = {}
    times: list[str] = []
    for c in comments:
        user = rec(c.get("user"))
        who = text(user.get("login"))
        if not _LATE_ACCEPT.match(text(c.get("body"))) or not who or user.get("type") != "User" or c.get("performed_via_github_app") or same_login(who, pull["author"]) or same_login(who, reviewer):
            continue
        if who not in allowed:
            allowed[who] = may_write(pull["repo"], who)
        if allowed[who]:
            times.append(text(c.get("created_at")))
    ids = sorted(named)
    return ids, [i for i in ids if any(t > first[i] and (before is None or t < before) for t in times)]


def _accepted_since(pull: dict, reviewer: str, posted: list[tuple[str, str]], comments: list[dict]) -> list[str]:
    """Ids to count again: Rev's latest record for this head sent it back for late blockers alone, and a person has
    accepted every one since. Nothing else would start Rev, because the head does not change."""
    records = [parse_verdict(said) for _, said in sorted(posted, key=lambda p: p[0])]
    here = [r for r in records if r is not None and r["pr"] == pull["number"] and r["head_sha"] == pull["head"]]
    if not here or here[-1]["outcome"] not in ("send_back", "close_rethink") or here[-1].get("kept") != []:
        return []
    named, accepted = _late_blockers(pull, reviewer, posted, comments)
    return accepted if named and accepted == named else []


def run(repo, pr) -> dict:
    pull = read_pull(repo, pr)

    def hold(reason: str, **extra) -> dict:
        return {"merge": False, "reason": reason, "head_sha": pull["head"], **extra}

    if pull["state"] != "open":
        return hold("pull_request_not_open")
    if pull["draft"]:
        return hold("pull_request_is_draft")
    settings = read_settings(pull["repo"], pull["default_branch"])
    reviewer = reviewer_login(settings)
    if not reviewer:
        return hold("reviewer_identity_not_configured")
    if same_login(reviewer, pull["author"]):
        return hold("author_cannot_approve")

    by_reviewer = lambda item: same_login(text(rec(item.get("user")).get("login")), reviewer)
    reviews = [r for r in read_all(f"/repos/{pull['repo']}/pulls/{pull['number']}/reviews") if by_reviewer(r)]
    comments = read_all(f"/repos/{pull['repo']}/issues/{pull['number']}/comments")
    from_comments = [(text(c.get("updated_at")), text(c.get("body"))) for c in comments if by_reviewer(c)]
    every_post = [(text(r.get("submitted_at")), text(r.get("body"))) for r in reviews] + from_comments
    accepted = _accepted_since(pull, reviewer, every_post, comments)
    if accepted:
        return hold("late_blocker_accepted", accepted_late_blockers=accepted)

    latest = next((r for r in reversed(reviews) if r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED")), None)
    if latest is None:
        return hold("no_approval")
    if latest["state"] != "APPROVED":
        return hold("approval_withdrawn")
    if latest.get("commit_id") != pull["head"]:
        return hold("head_moved")

    body = text(latest.get("body"))
    verdict, pin = parse_verdict(body), parse_pin_check(body)
    record = verdict or pin
    if record is None:
        return hold("approval_has_no_verdict_record")
    if record["pr"] != pull["number"]:
        return hold("record_for_another_pull_request")
    if record["head_sha"] != pull["head"]:
        return hold("record_for_another_head")
    if verdict and (verdict["outcome"] != "approve" or verdict.get("kind") not in ("no_findings", "tally")):
        return hold("verdict_is_not_approve")

    if verdict and is_int(verdict.get("late_blockers")) and verdict["late_blockers"] > 0:
        return hold("late_blocker_to_fix")

    # A verdict Rev posted after the approval, for the same head, replaces it.
    posted = [(text(r.get("submitted_at")), text(r.get("body"))) for r in reviews if r is not latest] + from_comments
    # Two runs of Rev can hold the same round at once. What one of them kept is not settled by the other's approval.
    for _, said in posted if verdict else ():
        other = parse_verdict(said)
        if other and other["pr"] == pull["number"] and other["head_sha"] == pull["head"] and other["outcome"] != "approve" and other.get("round") == verdict.get("round") and isinstance(other.get("kept"), list) and other["kept"]:
            return hold("sent_back_in_the_same_round")
    for at, said in posted:
        if at < text(latest.get("submitted_at")) or not _VERDICT_LIKE.search(said):
            continue
        other = parse_verdict(said)
        if other is None:
            return hold("later_verdict_unreadable")
        if other["pr"] == pull["number"] and other["head_sha"] == pull["head"] and other["outcome"] != "approve":
            return hold("replaced_by_later_verdict")

    named, accepted = _late_blockers(pull, reviewer, every_post, comments, text(latest.get("submitted_at")))
    if accepted != named:
        return hold("late_blocker_to_fix")

    not_green = checks_not_green(pull["repo"], pull["base"], pull["head"], settings["required_checks"])
    if not_green:
        return hold("checks_not_green", not_green=not_green)
    if pin:
        again = pin_check.check(pull, settings)
        if again["outcome"] != "approve":
            outside = again["reason"] in ("not_deploy_repo", "pin_routing_off")
            return hold("pin_approval_outside_deploy_repo" if outside else f"pin_check_{again['reason']}")
        now = again["record"]
        if pin["pinned_sha"] != now["pinned_sha"] or pin["pin_path"] != now["pin_path"] or not same_login(pin["repo"], pull["repo"]):
            return hold("pin_record_mismatch")
    assert_same_head(pull)
    return {"merge": True, "reason": "pin_check_approval" if pin else "jury_approval", "head_sha": pull["head"], "approved_by": text(rec(latest.get("user")).get("login"))}
