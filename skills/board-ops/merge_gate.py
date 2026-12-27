"""The merge gate of process/quality-dial.md, decided from what GitHub says and not from what the caller says.

Python twin of runMergeGate in portal/src/review/merge-gate.ts. Both run the cases in tests/fixtures/merge_gate.json.
"""
from __future__ import annotations

import re

import pin_check
from fleet_github import assert_same_head, checks_not_green, read, read_all, read_pull, read_settings, rec, reviewer_login, same_login, segment, text
from fleet_markers import is_int, parse_pin_check, parse_verdict

_VERDICT_LIKE = re.compile(r"<!--[ \t\n\r\f\v]*fleet-verdict", re.IGNORECASE)

#: A person's decision on the late blockers of a pull request: the first line of a comment (process/severity-rubric.md).
_LATE_DECISION = re.compile(r"[ \t]*late blockers?:[ \t]*(accept|fix)(?![A-Za-z0-9_-])", re.IGNORECASE | re.ASCII)


def _late_blocker_hold(pull: dict, reviewer: str, posted: list[tuple[str, str]], comments: list[dict], approved_at: str) -> str | None:
    """Why a late blocker holds the pull request, or None.

    Every record Rev posted here counts, whatever its head: each late blocker needs a person's comment written after the
    record that first named it and before the approval. "fix" also needs a new head. The person may write to the repo,
    and is neither the author nor the reviewer.
    """
    first: dict[str, tuple[str, str]] = {}
    for at, said in sorted(posted, key=lambda p: p[0]):
        record = parse_verdict(said)
        if record is None or record["pr"] != pull["number"] or not isinstance(record.get("late_blocker_ids"), list):
            continue
        for fid in record["late_blocker_ids"]:
            first.setdefault(str(fid), (at, record["head_sha"]))
    if not first:
        return None
    allowed: dict[str, bool] = {}
    decisions: list[tuple[str, bool]] = []
    for c in comments:
        said, user = _LATE_DECISION.match(text(c.get("body"))), rec(c.get("user"))
        who = text(user.get("login"))
        if not said or not who or user.get("type") != "User" or c.get("performed_via_github_app") or same_login(who, pull["author"]) or same_login(who, reviewer):
            continue
        if who not in allowed:
            access = rec(read(f"/repos/{pull['repo']}/collaborators/{segment(who)}/permission", (404,)))
            allowed[who] = access.get("permission") in ("admin", "write")
        if allowed[who]:
            decisions.append((text(c.get("created_at")), said.group(1).lower() == "fix"))
    for at, head in first.values():
        decision = next((d for d in sorted(decisions, key=lambda d: d[0], reverse=True) if at < d[0] < approved_at), None)
        if decision is None:
            return "late_blocker_needs_a_person"
        if decision[1] and head == pull["head"]:
            return "late_blocker_to_fix"
    return None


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
        return hold("late_blocker_needs_a_person")

    # A verdict Rev posted after the approval, for the same head, replaces it.
    comments = read_all(f"/repos/{pull['repo']}/issues/{pull['number']}/comments")
    posted = [(text(r.get("submitted_at")), text(r.get("body"))) for r in reviews if r is not latest]
    posted += [(text(c.get("updated_at")), text(c.get("body"))) for c in comments if by_reviewer(c)]
    for at, said in posted:
        if at < text(latest.get("submitted_at")) or not _VERDICT_LIKE.search(said):
            continue
        other = parse_verdict(said)
        if other is None:
            return hold("later_verdict_unreadable")
        if other["pr"] == pull["number"] and other["head_sha"] == pull["head"] and other["outcome"] != "approve":
            return hold("replaced_by_later_verdict")

    approved_at = text(latest.get("submitted_at"))
    late = _late_blocker_hold(pull, reviewer, [*posted, (approved_at, body)], comments, approved_at)
    if late:
        return hold(late)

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
